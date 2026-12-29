"""Keep the Hub binding separate from the files mounted into the Agent."""
import json
import os
import secrets
import stat
import sys
import tempfile
from pathlib import Path

PROPOSAL = '.registration.json'


def load(data, name, hub, restore):
    state = json.loads((data / 'identity.json').read_text())
    if not restore and (state['name'] != name or state['hub'] != hub):
        raise ValueError('Changing an Agent binding requires restore')
    for field in ('token', 'key'):
        if (data / 'auth' / field).read_text() != state[field] or not state[field]:
            raise ValueError('Inconsistent Agent credentials')
    fingerprint = data / 'agent/fingerprint'
    if state['fingerprint'] and fingerprint.read_text().strip() != state['fingerprint']:
        raise ValueError('Agent fingerprint mismatch')
    if restore and not state['fingerprint']:
        raise ValueError('Cannot restore an unconfirmed Agent')
    return state


def publish(project, path, content):
    def write(stream):
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())

    if sys.platform == 'darwin':
        import ctypes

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


def read_proposal(path, name, hub):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.geteuid():
        raise ValueError('Unsafe Agent proposal')
    state = json.loads(path.read_bytes())
    if state['name'] != name or state['hub'] != hub:
        raise ValueError('Agent proposal belongs to another binding')
    return dict(system=state['system'], token=state['token'])


def binding(data, name, hub, mode):
    if mode == 'new' and not os.path.lexists(data / 'identity.json'):
        path = data.parent / PROPOSAL
        if not os.path.lexists(path):
            if any(data.iterdir()):
                raise ValueError('Missing proposal for incomplete Agent data')
            state = dict(name=name, hub=hub, system=secrets.token_hex(8)[:15], token=secrets.token_hex(24))
            publish(data.parent, path, json.dumps(state))
        return dict(identity=None, proposal=read_proposal(path, name, hub))
    return dict(identity=load(data, name, hub, mode == 'restore'), proposal=None)


def save(data, state):
    path = data / 'identity.json'
    if path.exists() and json.loads(path.read_text()) == state:
        return False
    with tempfile.TemporaryDirectory(dir=data.parent) as tmp:
        candidate = Path(tmp) / 'identity.json'
        candidate.write_text(json.dumps(state))
        candidate.chmod(0o600)
        candidate.replace(path)
    return True


def install_credentials(data, state):
    for directory in (data / 'agent', data / 'auth'):
        if directory.is_symlink():
            raise ValueError('Unsafe Agent directory')
        directory.mkdir(mode=0o700, exist_ok=True)
    if any((data / 'agent').iterdir()):
        raise ValueError('Unexpected Agent data before registration')
    for field in ('key', 'token'):
        path = data / 'auth' / field
        if not os.path.lexists(path):
            publish(data.parent, path, state[field])
        elif path.is_symlink() or not path.is_file() or path.read_text() != state[field]:
            raise ValueError('Inconsistent Agent credentials')


def install(data, state, name, hub):
    if (data / 'identity.json').exists():
        previous = json.loads((data / 'identity.json').read_text())
        if any(previous[k] != state[k] for k in ('key', 'token', 'system')):
            raise ValueError('Hub returned a different system or credentials')
    else:
        proposed = read_proposal(data.parent / PROPOSAL, name, hub)
        if any(state[k] != value for k, value in proposed.items()) or state['name'] != name or state['fingerprint']:
            raise ValueError('Hub returned a different Agent binding')
        install_credentials(data, state)
    changed = save(data, dict(state, name=name, hub=hub))
    (data.parent / PROPOSAL).unlink(missing_ok=True)
    return changed


def confirm(data, fingerprint):
    state = json.loads((data / 'identity.json').read_text())
    if not fingerprint or (data / 'agent/fingerprint').read_text().strip() != fingerprint:
        raise ValueError('Hub and Agent fingerprints differ')
    if state['fingerprint'] and state['fingerprint'] != fingerprint:
        raise ValueError('Refusing a different fingerprint')
    return save(data, dict(state, fingerprint=fingerprint))


if __name__ == '__main__':
    os.umask(0o077)
    action, directory, *args = sys.argv[1:]
    data = Path(directory)
    if action == 'read':
        name, hub, mode = args
        print(json.dumps(binding(data, name, hub, mode)))
    elif action == 'install':
        print(json.dumps(install(data, json.load(sys.stdin)['identity'], *args)))
    elif action == 'confirm':
        print(json.dumps(confirm(data, json.load(sys.stdin)['fingerprint'])))
    else:
        sys.exit('Unknown operation')
