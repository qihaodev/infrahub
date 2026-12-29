"""Keep signing keys on the gateway and exchange only a CSR and its enrollment response."""
import fcntl
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

SERVER_NAME = 'gateway.infrahub.invalid'
CERT_DAYS = 365
RENEW_SECONDS = 30 * 86400
INSTANCE = re.compile(r'[a-z0-9][a-z0-9_-]*@[A-Za-z0-9][A-Za-z0-9._-]*')


def openssl(*args, data=None):
    return subprocess.run(['openssl', *args], input=data, text=True, capture_output=True, check=True).stdout


def save(path, state):
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        candidate = Path(tmp) / 'identity'
        candidate.write_text(json.dumps(state, sort_keys=True))
        candidate.chmod(0o600)
        candidate.replace(path)


def private_key():
    return openssl('genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256')


def request(key):
    return openssl('req', '-new', '-key', '/dev/stdin', '-subj', '/CN=infrahub-frp', data=key)


def issue(server, csr, purpose):
    extensions = f'basicConstraints=critical,CA:FALSE\nextendedKeyUsage={purpose}\n'
    if purpose == 'serverAuth':
        extensions += f'subjectAltName=DNS:{SERVER_NAME}\n'
    with tempfile.TemporaryDirectory() as tmp:
        ca, key, ext = [Path(tmp) / name for name in ('ca', 'key', 'ext')]
        ca.write_text(server['ca'])
        key.write_text(server['ca_key'])
        ext.write_text(extensions)
        return openssl('x509', '-req', '-CA', ca, '-CAkey', key, '-set_serial', str(secrets.randbits(150)),
                       '-days', str(CERT_DAYS), '-extfile', ext, data=csr)


def new_server():
    ca_key = private_key()
    ca = openssl('req', '-new', '-x509', '-key', '/dev/stdin', '-days', '3650',
                 '-subj', '/CN=infrahub-frps', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
                 '-addext', 'keyUsage=critical,keyCertSign,cRLSign', data=ca_key)
    state = dict(component='frps', key=private_key(), ca=ca, ca_key=ca_key,
                 token=secrets.token_hex(32), clients={})
    state['cert'] = issue(state, request(state['key']), 'serverAuth')
    return state


def check_pair(key, cert):
    if openssl('pkey', '-pubout', data=key) != openssl('x509', '-pubkey', '-noout', data=cert):
        raise ValueError('Key and certificate mismatch')


def validate(state, component, *, require_current=False):
    if state['component'] != component or not re.fullmatch('[0-9a-f]{64}', state['token']):
        raise ValueError('Unexpected implementation or incomplete identity')
    check_pair(state['key'], state['cert'])
    if component == 'frps':
        check_pair(state['ca_key'], state['ca'])
        if not isinstance(state['clients'], dict) or any(
            not INSTANCE.fullmatch(name) or not isinstance(value, str) or not re.fullmatch('[0-9a-f]{64}', value)
            for name, value in state['clients'].items()
        ):
            raise ValueError('Invalid client records')
        purpose = ['-purpose', 'sslserver', '-verify_hostname', SERVER_NAME]
    else:
        if not INSTANCE.fullmatch(state['server']) or not INSTANCE.fullmatch(state['name']):
            raise ValueError('Missing client binding')
        if 'admin' in state:
            admin = state['admin']
            if not re.fullmatch('[0-9a-f]{64}', admin['password']):
                raise ValueError('Invalid admin credential')
            check_pair(admin['key'], admin['cert'])
        purpose = ['-purpose', 'sslclient']
    with tempfile.TemporaryDirectory() as tmp:
        ca = Path(tmp) / 'ca'
        ca.write_text(state['ca'])
        # Expired leaves may be renewed only with the original key and a valid CA.
        openssl('verify', '-trusted', ca, '-check_ss_sig', ca)
        time_flags = [] if require_current else ['-no_check_time']
        openssl('verify', '-trusted', ca, *time_flags, *purpose, data=state['cert'])


def load(path, component, *, require_current=False):
    if path.is_symlink() or path.parent.is_symlink() or not path.is_file():
        raise ValueError('Missing or unsafe tunnel identity')
    state = json.loads(path.read_text())
    validate(state, component, require_current=require_current)
    return state


def check_destination(project, component, name):
    # A stopped or removed container cannot vouch for the directory being replaced.
    env = project / '.env'
    compose = project / 'compose.yml'
    if project.is_symlink():
        raise ValueError('Unsafe project')
    state = load(project / 'data/identity.json', component)
    # A staged identity can still carry the source name until enrollment finishes.
    pending = project / '.restore-target'
    if pending.is_file() and not pending.is_symlink() and pending.read_text().strip() == name:
        return
    if any(p.is_symlink() or not p.is_file() for p in (env, compose)):
        raise ValueError('Missing or unsafe managed Compose project')
    if f'COMPOSE_PROJECT_NAME=infrahub-{project.name}' not in env.read_text().splitlines():
        raise ValueError('Unexpected Compose project name')
    if component == 'frpc' and state['name'] != name:
        raise ValueError('Unexpected client instance')


def renew(state):
    return subprocess.run(['openssl', 'x509', '-noout', '-checkend', str(RENEW_SECONDS)],
                          input=state['cert'], text=True, capture_output=True).returncode != 0


def trust(state):
    return hashlib.sha256((state['ca'] + state['token']).encode()).hexdigest()


def prepare(project, component, name, server, restore):
    path = project / 'data/identity.json'
    if project.is_symlink() or path.parent.is_symlink() or path.is_symlink():
        raise ValueError('Unsafe project')
    created = not project.exists()
    if created:
        if restore:
            raise ValueError('Expected a restored identity')
        state = new_server() if component == 'frps' else dict(
            component='frpc', key=private_key(), name=name, server=server, pending=True)
        project.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=project.parent) as tmp:
            candidate = Path(tmp) / 'project'
            (candidate / 'data').mkdir(parents=True)
            save(candidate / 'data/identity.json', state)
            candidate.rename(project)
    if component == 'frps':
        with gateway_lock(path):
            state = load(path, component)
            if renew(state):
                state['cert'] = issue(state, request(state['key']), 'serverAuth')
                save(path, state)
                return {'changed': True}
        return {'changed': created}
    state = json.loads(path.read_text())
    pending = state.get('pending') is True
    if pending:
        if restore or set(state) != {'component', 'key', 'name', 'server', 'pending'} or state['component'] != component:
            raise ValueError('Invalid pending enrollment')
    else:
        validate(state, component)
    if not restore and (state['server'] != server or state['name'] != name):
        raise ValueError('Changing a client binding requires restore')
    return dict(changed=created, csr=request(state['key']), name=name, previous=state['name'],
                trust=None if pending else trust(state), renew=pending or renew(state))


@contextmanager
def gateway_lock(path):
    # Renewal and enrollment replace the same file. Lock its stable parent across the read and write.
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        yield
    finally:
        os.close(directory)


def authorize(path, enrollment, expected_name, *, readonly=False):
    if enrollment['name'] != expected_name or not INSTANCE.fullmatch(expected_name):
        raise ValueError('Enrollment does not match the declared instance')
    if readonly and enrollment['trust'] is None:
        raise ValueError('Restore requires an existing binding')
    with gateway_lock(path):
        return enroll(path, enrollment, readonly)


def enroll(path, enrollment, readonly):
    state = load(path, 'frps', require_current=True)
    public = openssl('req', '-pubkey', '-noout', '-verify', data=enrollment['csr'])
    fingerprint = hashlib.sha256(public.encode()).hexdigest()
    clients = state['clients']
    if enrollment['trust'] is not None:
        if enrollment['trust'] != trust(state) or clients.get(enrollment['previous']) != fingerprint:
            raise ValueError('Unrecognized server or client binding')
    name = enrollment['name']
    if clients.get(name, fingerprint) != fingerprint:
        raise ValueError('Another key is already registered for this client')
    if readonly:
        return
    response = {}
    if enrollment['renew']:
        response = dict(cert=issue(state, enrollment['csr'], 'clientAuth'), ca=state['ca'], token=state['token'])
    registered = name not in clients
    if registered:
        clients[name] = fingerprint
        save(path, state)
    return {'changed': registered, 'response': response}


def prepare_admin(state):
    # The loopback API has its own trust anchor, independent of the gateway CA.
    if 'admin' not in state:
        state['admin'] = dict(key=private_key(), password=secrets.token_hex(32))
    admin = state['admin']
    if 'cert' not in admin or renew(admin):
        admin['cert'] = openssl(
            'req', '-new', '-x509', '-key', '/dev/stdin', '-days', str(CERT_DAYS),
            '-subj', '/CN=frpc-admin', '-addext', 'subjectAltName=IP:127.0.0.1',
            '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
            data=admin['key'],
        )


def accept(path, name, server, response):
    state = json.loads(path.read_text())
    updated = dict(state, **response, name=name, server=server)
    updated.pop('pending', None)
    validate(updated, 'frpc')
    if not state.get('pending') and trust(state) != trust(updated):
        raise ValueError('Refusing a different gateway identity')
    if 'admin' in updated:
        updated['admin'] = updated['admin'].copy()
    prepare_admin(updated)
    changed = state != updated
    if changed:
        save(path, updated)
    return {'changed': changed}


if __name__ == '__main__':
    os.umask(0o077)
    action, component, location, *args = sys.argv[1:]
    path = Path(location)
    if action == 'validate':
        state = load(path, component)
        if renew(state) or (component == 'frpc' and 'admin' in state and renew(state['admin'])):
            print('renew')
    elif action == 'destination':
        check_destination(path, component, args[0])
    elif action == 'prepare':
        print(json.dumps(prepare(path, component, args[0], args[1], args[2] == 'restore')))
    elif action in ('authorize', 'check'):
        print(json.dumps(authorize(path, json.load(sys.stdin), args[0], readonly=action == 'check')))
    elif action == 'accept':
        print(json.dumps(accept(path, *args, json.load(sys.stdin)['response'])))
    else:
        sys.exit('Unknown identity operation')
