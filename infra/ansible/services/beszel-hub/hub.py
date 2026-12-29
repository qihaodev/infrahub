"""Manage Beszel through its loopback API. Credentials only cross stdin/stdout."""
import fcntl
import hashlib
import json
import os
import re
import secrets
import stat
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class LocalOnly(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('Unexpected Hub redirect')


class Hub:
    def __init__(self, port):
        self.base = f'http://127.0.0.1:{int(port)}/api/'
        self.http = build_opener(ProxyHandler({}), LocalOnly())
        self.token = None

    def request(self, path, body=None, method=None):
        headers = {'Content-Type': 'application/json'}
        if self.token:
            headers['Authorization'] = self.token
        data = None if body is None else json.dumps(body).encode()
        request = Request(self.base + path, data, headers, method=method)
        with self.http.open(request, timeout=10) as response:
            return json.load(response)

    def first_run(self):
        # Compose publishes the port before PocketBase finishes migrations.
        deadline = time.monotonic() + 45
        while True:
            try:
                return self.request('beszel/first-run')['firstRun']
            except (URLError, ConnectionError, TimeoutError) as error:
                if time.monotonic() >= deadline or (isinstance(error, HTTPError) and error.code < 500):
                    raise
                time.sleep(1)

    def login(self, credentials, collection='users'):
        self.token = None
        body = dict(identity=credentials['email'], password=credentials['password'])
        auth = self.request(f'collections/{collection}/auth-with-password', body)
        self.token = auth['token']
        return auth['record']

    def authorize(self, state):
        user = self.login(state['automation'])
        if (user['role'] != 'user' or user['id'] != state['automation']['id']
                or not user['id'] or not state['owner'] or user['id'] == state['owner']):
            raise ValueError('Unexpected automation account')
        info = self.request('beszel/info')
        if info['v'] != '0.21.2' or not info['key'].startswith('ssh-ed25519 '):
            raise ValueError('Unexpected Hub version or key')
        return info['key']

    def records(self, collection):
        page = 1
        while True:
            result = self.request(f'collections/{collection}/records?perPage=200&page={page}&sort=id')
            yield from result['items']
            if page >= result['totalPages']:
                return
            page += 1

    def create_system(self, name, users, system, token):
        # PocketBase commits the proposed system and its token in one transaction.
        record = dict(id=system, name=name, host=name, port='45876', status='pending', users=users)
        self.request('batch', {'requests': [
            dict(method='POST', url='/api/collections/systems/records', body=record),
            dict(method='POST', url='/api/collections/fingerprints/records', body=dict(system=system, token=token)),
        ]})


def publish(path, value):
    def write(stream):
        json.dump(value, stream)
        stream.flush()
        os.fsync(stream.fileno())

    if sys.platform == 'darwin':
        import ctypes

        project = path.parent.parent if path.parent.name == 'data' else path.parent
        with tempfile.TemporaryDirectory(dir=project) as directory:
            candidate = Path(directory) / path.name
            with os.fdopen(os.open(candidate, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as stream:
                write(stream)
            rename_excl = 0x4
            if ctypes.CDLL(None, use_errno=True).renamex_np(os.fsencode(candidate), os.fsencode(path), rename_excl):
                error = ctypes.get_errno()
                raise OSError(error, os.strerror(error), path)
        return

    directory = os.open(path.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open('.', os.O_TMPFILE | os.O_WRONLY, 0o600, dir_fd=directory)
        with os.fdopen(fd, 'w') as stream:
            write(stream)
            # A directory fd forces linkat to follow the proc link to the unnamed inode.
            os.link(f'/proc/self/fd/{fd}', path.name, dst_dir_fd=directory, follow_symlinks=True)
    finally:
        os.close(directory)


def check_storage(data):
    for file in ('data.db', 'id_ed25519'):
        stored = (data / 'hub' / file).lstat()
        if not stat.S_ISREG(stored.st_mode) or not stored.st_size:
            raise ValueError('Incomplete Hub storage')


def initialize(hub, data, config):
    if os.geteuid() != 0 or os.path.lexists(data / 'identity.json'):
        raise ValueError('Unsafe or previously initialized Hub')
    pending = data.parent / '.accounts'
    owner_file = data / 'owner.json'
    if not pending.exists() and os.path.lexists(owner_file):
        raise ValueError('Missing initialization credentials')
    first = hub.first_run()
    check_storage(data)
    if not pending.exists():
        if first is not True:
            raise ValueError('Hub already has users')
        # Both passwords must survive a lost response to either account creation.
        publish(pending, dict(owner=dict(email=config['owner_email'], password=secrets.token_urlsafe(30)),
                              automation=dict(email='infrahub@mock.test', password=secrets.token_urlsafe(30))))
    credentials = json.loads(pending.read_bytes())
    owner, automation = credentials['owner'], credentials['automation']
    if automation['email'] != 'infrahub@mock.test':
        raise ValueError('Unexpected bootstrap accounts')
    if os.path.lexists(owner_file) and json.loads(owner_file.read_bytes()) != owner:
        raise ValueError('Owner credentials changed')
    if owner['email'] != config['owner_email']:
        if first is not True:
            raise ValueError('Unexpected bootstrap accounts')
        owner['email'] = config['owner_email']
        # Keep .accounts authoritative across interruptions; owner.json can be republished.
        with tempfile.TemporaryDirectory(dir=pending.parent) as staging:
            updated = Path(staging) / '.accounts'
            publish(updated, credentials)
            owner_file.unlink(missing_ok=True)
            updated.replace(pending)
    if not owner_file.exists():
        publish(owner_file, owner)
    if first is True:
        hub.request('beszel/create-user', owner)
    admin = hub.login(owner)
    if admin['role'] != 'admin':
        raise ValueError('Unexpected owner role')
    hub.login(owner, '_superusers')
    account = dict(automation, passwordConfirm=automation['password'], role='user', verified=True)
    try:
        created = hub.request('collections/users/records', account)
    except HTTPError as error:
        if error.code != 400:
            raise
        # A duplicate email is not evidence of ownership. Require the saved password.
        created = hub.login(automation)
    state = dict(owner=admin['id'], owner_email=owner['email'],
                 automation=dict(automation, id=created['id']))
    state['key'] = hub.authorize(state)
    publish(data / 'identity.json', state)
    pending.unlink()
    return {'changed': True}


def existing_system(hub, users, key, name, identity, restore):
    original = identity['name']
    if (not original or not identity['token'] or identity['key'] != key
            or not re.fullmatch('[a-z0-9]{15}', identity['system'])
            or not isinstance(identity['fingerprint'], str) or (restore and not identity['fingerprint'])):
        raise ValueError('Invalid Agent credentials')
    if name != original and not restore:
        raise ValueError('Agent rename requires restore')
    matches = [s for s in hub.records('systems') if s['id'] == identity['system'] or s['name'] in (name, original)]
    if len(matches) != 1:
        raise ValueError('Missing or ambiguous Agent system')
    system = matches[0]
    if (system['id'] != identity['system'] or system['name'] not in (name, original)
            or system['host'] != system['name'] or system['port'] != '45876'
            or sorted(system['users']) != sorted(users) or system['status'] not in ('pending', 'down', 'up')):
        raise ValueError('Unexpected Agent record or permissions')
    bindings = [b for b in hub.records('fingerprints') if b['system'] == system['id'] or b['token'] == identity['token']]
    if (len(bindings) != 1 or bindings[0]['system'] != system['id'] or bindings[0]['token'] != identity['token']):
        raise ValueError('Missing or conflicting Agent token')
    fingerprint = bindings[0]['fingerprint']
    if not isinstance(fingerprint, str) or (identity['fingerprint'] and fingerprint != identity['fingerprint']):
        raise ValueError('Agent fingerprint changed')
    return system, fingerprint


def register_proposal(hub, users, key, name, proposal):
    if (not isinstance(proposal, dict)
            or not re.fullmatch('[a-f0-9]{15}', proposal.get('system') or '')
            or not re.fullmatch('[a-f0-9]{48}', proposal.get('token') or '')):
        raise ValueError('Invalid Agent proposal')
    system, token = proposal['system'], proposal['token']
    identity = dict(name=name, system=system, token=token, key=key, fingerprint='')
    create = not any(s['name'] == name or s['id'] == system for s in hub.records('systems'))
    if create:
        if any(b['system'] == system or b['token'] == token for b in hub.records('fingerprints')):
            raise ValueError('Conflicting Agent binding')
        hub.create_system(name, users, system, token)
    record, fingerprint = existing_system(hub, users, key, name, identity, False)
    if record['status'] != 'pending' or fingerprint:
        raise ValueError('Cannot adopt a bound system')
    return dict(changed=create, identity=identity)


def agent_action(hub, state, action, payload):
    name = payload['name']
    identity = payload['identity']
    users = [state['automation']['id'], state['owner']]
    key = state['key']
    restore = payload.get('restore') is True
    if not name or action not in ('register', 'check', 'confirm'):
        raise ValueError('Invalid Agent request')
    if identity is None:
        if action != 'register' or restore:
            raise ValueError('Missing Agent identity')
        return register_proposal(hub, users, key, name, payload.get('proposal'))
    if payload.get('proposal') is not None:
        raise ValueError('Ambiguous Agent registration')
    if action == 'confirm':
        for _ in range(60):
            system, fingerprint = existing_system(hub, users, key, name, identity, False)
            if system['status'] == 'up' and fingerprint:
                return dict(changed=False, fingerprint=fingerprint)
            time.sleep(2)
        raise TimeoutError('Agent did not connect')
    system, _ = existing_system(hub, users, key, name, identity, restore)
    if restore and system['name'] != name and system['status'] == 'up':
        raise ValueError('Stop the source Agent and wait for it to go offline before migration')
    if action == 'check':
        if not identity['fingerprint']:
            raise ValueError('Unconfirmed Agent identity')
        return {'changed': False}
    changed = system['name'] != name
    if changed:
        hub.request(f"collections/systems/records/{system['id']}", dict(name=name, host=name), 'PATCH')
        existing_system(hub, users, key, name, dict(identity, name=name), False)
    return dict(changed=changed, identity=dict(identity, name=name))


def check_endpoints(project, config):
    expected = {
        'COMPOSE_PROJECT_NAME': f'infrahub-{project.name}',
        'APP_URL': config.get('app_url', f'http://127.0.0.1:{config["app_port"]}'),
        'APP_PORT': str(config['app_port']),
        'HUB_URL': config.get('hub_url', ''),
        'AGENT_PORT': str(config.get('agent_port', 8091)),
    }
    lines = (project / '.env').read_text().splitlines()
    deployed = dict(line.split('=', 1) for line in lines)
    if len(lines) != len(deployed) or any(deployed.get(k) != v for k, v in expected.items()):
        raise ValueError('Deploy the declared Hub endpoints first')
    return deployed


def check_gateway(project, state, deployed, active):
    runtime = project / 'run'
    if hashlib.sha256((runtime / 'ca.pem').read_bytes()).hexdigest() != state['ca_sha256']:
        raise ValueError('Unexpected gateway authority')
    policy = hashlib.sha256((project / 'Caddyfile').read_bytes()).hexdigest()
    for name, revision in [('CA_REVISION', state['ca_sha256']), ('POLICY_REVISION', policy)]:
        if deployed.get(name) != revision or f'{name}={revision}' not in active:
            raise ValueError('Stale gateway revision')


def authorize(hub, data, config):
    check_storage(data)
    path = data / 'identity.json'
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077 or info.st_uid != 0:
        raise ValueError('Unsafe Hub identity')
    state = json.loads(path.read_bytes())
    if config is not None and state['owner_email'] != config['owner_email']:
        raise ValueError('Hub owner changed')
    if hub.first_run() is not False or hub.authorize(state) != state['key']:
        raise ValueError('Unexpected Hub identity')
    return state


def run(hub, project, action, payload):
    data = project / 'data'
    if project.is_symlink() or data.is_symlink() or any(path.is_symlink() for path in data.rglob('*')):
        raise ValueError('Unsafe Hub data directory')
    if action == 'backup':
        authorize(hub, data, None)
        return {'changed': False}
    config = payload['config']
    # Serialize check-and-create and restore renames without a persistent lock file.
    fd = os.open(data, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if action in ('init', 'register'):
            fcntl.flock(fd, fcntl.LOCK_EX)
        if action == 'init':
            return initialize(hub, data, config)
        deployed = check_endpoints(project, config)
        state = authorize(hub, data, config)
        if action == 'ready':
            if 'hub_url' not in config:
                check_gateway(project, state, deployed, payload['gateway'])
            return {'changed': False}
        return agent_action(hub, state, action, payload)
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        action, project, port = sys.argv[1:]
        payload = {} if action == 'backup' else json.load(sys.stdin)
        print(json.dumps(run(Hub(port), Path(project), action, payload)))
    except Exception:
        sys.exit('Beszel Hub operation failed')
