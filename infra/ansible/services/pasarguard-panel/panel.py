"""Local PasarGuard API client. Only the Node registration payload crosses SSH."""
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


ADMINISTRATOR_ROLE_ID = 2
# deploy.yml distinguishes interrupted key delivery without exposing the setup output.
EXIT_API_KEY_CONFLICT = 42


class KeyConflict(Exception):
    pass


def create_project(project):
    with tempfile.TemporaryDirectory(dir=project.parent) as tmp:
        staged = Path(tmp) / 'project'
        staged.mkdir(mode=0o700)
        (staged / 'data/runtime').mkdir(parents=True)
        (staged / 'data/initializing').write_text('InfraHub setup ' + secrets.token_hex(16))
        if os.path.lexists(project):
            raise FileExistsError(project)
        staged.rename(project)


def publish_secret(path, content):
    # A partial write must never look like a completed setup on retry.
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w') as stream:
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())
        os.link(stream.name, path)


class LocalOnly(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('Panel redirects are not allowed')


class Panel:
    def __init__(self, service, port):
        self.container = 'infrahub-' + service
        self.root = Path('/opt/infrahub') / service
        self.base = f'http://127.0.0.1:{int(port)}/api/'
        self.http = build_opener(ProxyHandler({}), LocalOnly())
        self.headers = {}
        self.node_changed = False

    def request(self, path, body=None, method=None, form=False):
        data = None
        headers = self.headers.copy()
        if body is not None:
            data = (urlencode(body) if form else json.dumps(body)).encode()
            if not form:
                headers['Content-Type'] = 'application/json'
        request = Request(self.base + path, data=data, headers=headers, method=method)
        with self.http.open(request, timeout=15) as response:
            return json.loads(response.read() or 'null')

    def verify_endpoint(self, port):
        info = json.loads(subprocess.check_output(['docker', 'inspect', self.container]))[0]
        runtime = str(self.root / 'data/runtime')
        if (not info['State']['Running'] or f'UVICORN_PORT={port}' not in info['Config']['Env']
                or 'UVICORN_HOST=127.0.0.1' not in info['Config']['Env']
                or not any(m['Source'] == runtime and m['Destination'] == '/var/lib/pasarguard'
                           for m in info['Mounts'])):
            raise ValueError('Unexpected Panel endpoint')

    def login(self, credentials):
        token = self.request('admin/token', credentials, form=True)['access_token']
        self.headers = {'Authorization': 'Bearer ' + token}

    def initialize(self, owner_username):
        key = self.root / 'data/machine.key'
        pending = self.root / 'data/initializing'
        if key.exists():
            return
        if not pending.is_file():
            raise ValueError('Missing Panel automation identity')
        owner = self.root / 'owner.json'
        if not owner.exists():
            publish_secret(owner, json.dumps(dict(username=owner_username, password=password())))
        credentials = json.loads(owner.read_text())
        try:
            self.login(credentials)
        except HTTPError as error:
            if error.code != 401:
                raise
            output = subprocess.check_output(['docker', 'exec', self.container, 'python',
                                              '/code/pasarguard-cli.py', 'generate-temp-key'], text=True)
            temp = re.search(r'Temp key:\s*([a-f0-9-]{36})', output).group(1)
            self.request('setup/owner', dict(credentials, key=temp))
            self.login(credentials)
        name = 'infrahub'
        # Only resume an account created by this pending setup, never adopt a namesake.
        marker = pending.read_text().strip()
        rights = {'nodes': dict(read=True, create=True, update=True, reconnect=True)}
        # A matching role ID alone does not establish non-Owner status or Node permissions.
        roles = self.request('admin-roles')['roles']
        role = next((r for r in roles if r['id'] == ADMINISTRATOR_ROLE_ID), None)
        if (not role or role['name'] != 'administrator' or role['is_owner']
                or not all(role['permissions']['nodes'][k] is True for k in rights['nodes'])):
            raise ValueError('Unexpected automation role')
        admin = next((a for a in self.request('admins')['admins'] if a['username'] == name), None)
        if admin is None:
            admin = self.request('admin', dict(username=name, password=password(), role_id=role['id'], note=marker))
        if not marker or admin.get('note') != marker or admin['role']['id'] != role['id']:
            raise ValueError('Unexpected automation account')
        try:
            issued = self.request('api_key', dict(name=name, admin_id=admin['id'],
                                                   inherit_permissions=False, permissions=rights))
        except HTTPError as error:
            if error.code == 409:
                raise KeyConflict from error
            raise
        publish_secret(key, issued['api_key'])

    def authorize(self):
        self.headers = {'X-Api-Key': (self.root / 'data/machine.key').read_text().strip()}
        return self.request('nodes')['nodes']

    def ensure_node(self, nodes, payload, verify_only=False):
        desired = payload['node']
        binding = payload['binding']
        matches = [n for n in nodes if n['api_key'] == desired['api_key'] or n['name'] == desired['name']]
        if not matches and not binding:
            if verify_only:
                raise ValueError('Missing Node binding')
            node = self.request('node', dict(desired, keep_alive=60, connection_type='grpc'))
            self.node_changed = True
        else:
            if len(matches) != 1:
                raise ValueError('Missing or ambiguous Node binding')
            node = matches[0]
            if (node['api_key'] != desired['api_key'] or node['name'] != desired['name']
                    or binding and node['id'] != binding or node['status'] in ('disabled', 'limited')
                    or node['server_ca'].strip() not in (desired['server_ca'].strip(), payload['previous_ca'].strip())):
                raise ValueError('Conflicting or revoked Node identity')
            if verify_only:
                if node['status'] != 'connected':
                    return 'offline'
                same_endpoint = all(str(node[k]) == str(desired[k]) for k in ('address', 'port'))
                return 'connected-here' if same_endpoint else 'connected-elsewhere'
            changes = {k: v for k, v in desired.items() if str(node[k]).strip() != str(v).strip()}
            if changes:
                node = self.request(f"node/{node['id']}", changes, 'PUT')
                self.node_changed = True
        path = f"node/{node['id']}"
        if node['status'] != 'connected':
            self.request(path + '/reconnect', method='POST')
            self.node_changed = True
        for _ in range(45):
            current = self.request(path)
            if current['status'] == 'connected' and all(
                    str(current[k]).strip() == str(v).strip() for k, v in desired.items()):
                return current['id']
            time.sleep(2)
        raise TimeoutError('Node connection failed')


def password():
    # The random token supplies entropy but does not guarantee all required character classes.
    return secrets.token_urlsafe(32) + 'AZaz42!'


def main(action, service, port, owner_username=None):
    panel = Panel(service, port)
    panel.verify_endpoint(port)
    if action == 'initialize':
        try:
            panel.initialize(owner_username)
        except KeyConflict:
            sys.exit(EXIT_API_KEY_CONFLICT)
    nodes = panel.authorize()
    if action == 'initialize':
        pending = panel.root / 'data/initializing'
        if pending.exists():
            pending.unlink()
            print('initialized')
    if action in ('ensure-node', 'verify-node'):
        print(panel.ensure_node(nodes, json.load(sys.stdin), verify_only=action == 'verify-node'))
        if panel.node_changed:
            print('changed', file=sys.stderr)


if __name__ == '__main__':
    os.umask(0o077)
    if sys.argv[1] == 'create':
        create_project(Path(sys.argv[2]))
    else:
        main(*sys.argv[1:])
