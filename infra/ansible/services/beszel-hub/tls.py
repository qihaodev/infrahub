"""Bind the Hub to a Caddy root; intermediate and server certificates are disposable."""
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path


def digest(pem):
    return hashlib.sha256(pem.encode()).hexdigest()


def read_private(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid()
            or info.st_mode & 0o077):
        raise ValueError('Unsafe Hub TLS file')
    return path.read_bytes().decode()


def publish(path, content):
    # An interrupted write must not leave an unrecognized file in the backup tree.
    staging = path.parent.parent if path.parent.name == 'data' else path.parent
    with tempfile.TemporaryDirectory(dir=staging) as tmp:
        candidate = Path(tmp) / path.name
        candidate.write_text(content)
        candidate.chmod(0o600)
        candidate.replace(path)


def generate_ca(project, image):
    # Validation provisions Caddy's PKI without a listener. Never bootstrap trust from
    # the live gateway or allow Caddy to regenerate a missing, already pinned root.
    with tempfile.TemporaryDirectory(dir=project) as tmp:
        subprocess.run(['docker', 'run', '--rm', '--network=none', '-v', f'{tmp}:/data',
                        '-v', f'{project}/Caddyfile:/etc/caddy/Caddyfile:ro', image,
                        'caddy', 'validate', '--config', '/etc/caddy/Caddyfile'],
                       stdout=subprocess.DEVNULL, check=True)
        ca = Path(tmp) / 'caddy/pki/authorities/local'
        return read_private(ca / 'root.key'), (ca / 'root.crt').read_text()


def check_pair(key, cert):
    def openssl(*args, data):
        return subprocess.run(['openssl', *args], input=data, text=True, capture_output=True, check=True).stdout

    public = openssl('pkey', '-passin', 'pass:', '-pubout', data=key)
    if public != openssl('x509', '-noout', '-pubkey', data=cert):
        raise ValueError('TLS key and certificate mismatch')
    if openssl('x509', data=cert) != cert:
        raise ValueError('Expected a single PEM certificate')
    with tempfile.TemporaryDirectory() as tmp:
        trusted = Path(tmp) / 'ca.pem'
        trusted.write_text(cert)
        openssl('verify', '-trusted', trusted, '-check_ss_sig', trusted, data='')


def identity_digest(state):
    unbound = {name: value for name, value in state.items() if name != 'ca_sha256'}
    return digest(json.dumps(unbound, sort_keys=True, separators=(',', ':')))


def ca_transaction(marker, state):
    if not os.path.lexists(marker):
        return None
    transaction = json.loads(read_private(marker))
    if (not isinstance(transaction, dict) or set(transaction) != {'identity_sha256', 'ca_sha256'}
            or not isinstance(transaction['ca_sha256'], str)
            or not re.fullmatch('[0-9a-f]{64}', transaction['ca_sha256'])
            or transaction['identity_sha256'] != identity_digest(state)):
        raise ValueError('Invalid Hub CA transaction')
    return transaction['ca_sha256']


def authority(project, image, allow_create):
    identity = project / 'data/identity.json'
    path = project / 'data/ca.json'
    state = json.loads(read_private(identity))
    if not isinstance(state, dict):
        raise ValueError('Invalid Hub identity')
    marker = project / '.tls-ca-init'
    pending = ca_transaction(marker, state)
    unbound = 'ca_sha256' not in state
    missing = not os.path.lexists(path)
    if (unbound or pending is not None) and not allow_create:
        raise ValueError('Missing or unfinished Hub CA binding')
    if missing:
        if not unbound:
            raise ValueError('Missing pinned Hub CA')
        key, cert = generate_ca(project, image)
    else:
        ca = json.loads(read_private(path))
        if (not isinstance(ca, dict) or set(ca) != {'key', 'cert'}
                or not all(isinstance(value, str) for value in ca.values())):
            raise ValueError('Invalid Hub CA metadata')
        key, cert = ca['key'], ca['cert']
        fingerprint = digest(cert)
        if (fingerprint != state.get('ca_sha256', pending)
                or pending is not None and fingerprint != pending):
            raise ValueError('Unexpected Hub CA')
    check_pair(key, cert)
    if missing:
        # Record intent before publishing the CA; a lone CA is never evidence of ownership.
        publish(marker, json.dumps(dict(identity_sha256=identity_digest(state), ca_sha256=digest(cert))))
        publish(path, json.dumps(dict(key=key, cert=cert)))
    if unbound:
        state['ca_sha256'] = digest(cert)
        publish(identity, json.dumps(state))
    if unbound or pending is not None:
        marker.unlink()
    return key, cert, unbound or pending is not None


def check_restore(project):
    # A Hub that never used the internal gateway can bind its first root at startup.
    if not os.path.lexists(project / 'data/ca.json'):
        state = json.loads(read_private(project / 'data/identity.json'))
        if 'ca_sha256' not in state:
            return
    authority(project, image=None, allow_create=False)


def prepare(project, image):
    data, runtime = project / 'data', project / 'run'
    if project.is_symlink() or data.is_symlink() or runtime.is_symlink():
        raise ValueError('Unsafe Hub TLS directory')
    fd = os.open(data, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        if not os.path.samestat(os.fstat(fd), data.lstat()):
            raise ValueError('Hub project replaced')
        runtime.mkdir(mode=0o700, exist_ok=True)
        info = runtime.stat()
        if info.st_uid != os.geteuid():
            raise ValueError('Unexpected Hub TLS directory owner')
        permissions_changed = stat.S_IMODE(info.st_mode) != 0o700
        if permissions_changed:
            runtime.chmod(0o700)
        env = project / '.env'
        internal = os.path.lexists(env) and 'HUB_URL=' in read_private(env).splitlines()
        anchor, signer = runtime / 'ca.pem', runtime / 'ca.key'
        provisioned = internal or os.path.lexists(anchor) or os.path.lexists(signer)
        key, cert, changed = authority(project, image, allow_create=not provisioned)
        for path, content in [(anchor, cert), (signer, key)]:
            if not os.path.lexists(path):
                publish(path, content)
                changed = True
            elif read_private(path) != content:
                raise ValueError('Unexpected gateway CA')
        return dict(changed=changed or permissions_changed, revision=digest(cert))
    finally:
        os.close(fd)


if __name__ == '__main__':
    os.umask(0o077)
    if os.geteuid() != 0:
        sys.exit('Hub TLS requires root')
    try:
        if sys.argv[1] == 'check-restore':
            check_restore(Path(sys.argv[2]))
        else:
            project, image = sys.argv[1:]
            print(json.dumps(prepare(Path(project), image)))
    except Exception:
        sys.exit('Beszel Hub TLS operation failed')
