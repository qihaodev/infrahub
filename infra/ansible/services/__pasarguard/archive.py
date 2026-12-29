"""PasarGuard snapshots contain only persistent identity and application state."""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import uuid
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

PANEL = 'pasarguard-panel'
NODE = 'pasarguard-node'
NODE_API_KEY_PREFIX = 'API_KEY='
DB = 'runtime/db.sqlite3'
FILES = {PANEL: ('machine.key', DB), NODE: ('identity.json', 'node.env', 'binding',
         'certs/ssl_cert.pem', 'certs/ssl_key.pem')}
ARCHIVE = 'backup.tar.gz'


def digest(path):
    with path.open('rb') as stream:
        result = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def check_destination(project, compose_digest):
    # Recovery must still work when the managed project's identity is damaged.
    env = project / '.env'
    compose = project / 'compose.yml'
    if project.is_symlink() or (project / 'data').is_symlink() or any(
            path.is_symlink() or not path.is_file() for path in (env, compose)):
        raise ValueError('Missing or unsafe managed project')
    if digest(compose) != compose_digest:
        raise ValueError('Unexpected PasarGuard implementation or Compose version')
    lines = env.read_text().splitlines()
    for key, expected in [('COMPOSE_PROJECT_NAME', 'infrahub-' + project.name), ('INFRAHUB_SERVICE', project.name)]:
        if [line for line in lines if line.startswith(key + '=')] != [f'{key}={expected}']:
            raise ValueError('Unexpected PasarGuard project ownership')


def node_api_key(env):
    return env.strip()[len(NODE_API_KEY_PREFIX):]


def check(project, implementation, complete=False):
    data = project / 'data'
    if project.is_symlink() or data.is_symlink() or not data.is_dir():
        raise ValueError('Missing or unsafe project data directory')
    if not complete and implementation == PANEL and (data / 'initializing').is_file():
        return
    for name in FILES[implementation]:
        path = data / name
        if name == 'binding' and not complete and (data / 'pending').is_file():
            continue
        if path.parent.is_symlink() or path.is_symlink() or not path.is_file() or not path.stat().st_size:
            raise ValueError(f'Missing or unsafe {name}; refusing to generate a new identity')
    if implementation == NODE:
        if complete and (data / 'previous.pem').exists():
            raise ValueError('Finish certificate rotation before backup')
        env = (data / 'node.env').read_text()
        if (not re.fullmatch(NODE_API_KEY_PREFIX + r'[0-9a-f-]{36}\n?', env)
                or not uuid.UUID(node_api_key(env)).int):
            raise ValueError('Invalid Node API key')
        if complete and int((data / 'binding').read_text()) < 1:
            raise ValueError('Invalid Node binding')
        if not all(json.loads((data / 'identity.json').read_text()).get(k) for k in ('name', 'panel')):
            raise ValueError('Incomplete Node identity')
        cert, private = data / 'certs/ssl_cert.pem', data / 'certs/ssl_key.pem'
        public = subprocess.check_output(['openssl', 'x509', '-in', cert, '-noout', '-pubkey'])
        if public != subprocess.check_output(['openssl', 'pkey', '-in', private, '-pubout', '-passin', 'pass:']):
            raise ValueError('Invalid Node certificate')


def database(path):
    return closing(sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True))


def backup(project, store, implementation, host, image):
    check(project, implementation, complete=True)
    now = datetime.now(timezone.utc)
    snapshot = now.strftime('%Y%m%dT%H%M%SZ-') + uuid.uuid4().hex[:12]
    store.mkdir(mode=0o700, parents=True, exist_ok=True)
    store.chmod(0o700)
    with tempfile.TemporaryDirectory(dir=store) as tmp:
        work = Path(tmp)
        publish = work / 'publish'
        publish.mkdir(mode=0o700)
        manifest = dict(format=1, service=project.name, implementation=implementation, source=host,
                        image=image, id=snapshot, time=now.isoformat())
        (work / 'manifest.json').write_text(json.dumps(manifest))
        archive = publish / ARCHIVE
        with tarfile.open(archive, 'w:gz', dereference=True) as tar:
            tar.add(work / 'manifest.json', arcname='manifest.json')
            for name in FILES[implementation]:
                source = project / 'data' / name
                if name == DB:
                    with database(source) as db, closing(sqlite3.connect(work / 'snapshot')) as copy:
                        db.backup(copy)
                    source = work / 'snapshot'
                tar.add(source, arcname='data/' + name, recursive=False)
        (publish / (ARCHIVE + '.sha256')).write_text(f'{digest(archive)}  {ARCHIVE}\n')
        unpack(publish, work / 'verify', implementation, image)
        publish.rename(store / snapshot)
    print(json.dumps({'id': snapshot, 'path': str(store / snapshot / ARCHIVE)}))


def unpack(source, staging, implementation, image):
    archive = source / ARCHIVE
    sidecar = source / (ARCHIVE + '.sha256')
    if archive.is_symlink() or sidecar.is_symlink() or digest(archive) != sidecar.read_text().split()[0]:
        raise ValueError('Archive checksum mismatch')
    staging.mkdir(mode=0o700)
    expected = {'manifest.json', *('data/' + name for name in FILES[implementation])}
    with tarfile.open(archive, 'r:gz') as tar:
        for entry in tar:
            if entry.name not in expected or not entry.isreg() or entry.issparse():
                raise ValueError('Unexpected, duplicate or unsafe archive entry')
            expected.remove(entry.name)
            if entry.size > shutil.disk_usage(staging).free:
                raise ValueError('Insufficient staging space')
            target = staging / entry.name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with tar.extractfile(entry) as src, target.open('xb') as dest:
                shutil.copyfileobj(src, dest)
    if expected:
        raise ValueError('Incomplete backup')
    manifest = json.loads((staging / 'manifest.json').read_text())
    if (manifest['implementation'], manifest['format'], manifest['image']) != (implementation, 1, image):
        raise ValueError('Incompatible implementation, format or image')
    check(staging, implementation, complete=True)
    if implementation == PANEL:
        with database(staging / 'data' / DB) as db:
            if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                raise ValueError('SQLite integrity check failed')
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if not {'users', 'nodes', 'admins', 'api_keys'} <= tables:
                raise ValueError('Not a Panel database')
    return {key: manifest[key] for key in ('service', 'source', 'id')}


def restore_panel(project, panel):
    path = project / 'data/identity.json'
    identity = json.loads(path.read_text())
    identity['panel'] = panel
    path.write_text(json.dumps(identity))


def build_binding(project, address, port):
    data = project / 'data'
    identity = json.loads((data / 'identity.json').read_text())
    return dict(
        binding=int((data / 'binding').read_text()),
        previous_ca='',
        node=dict(
            name=identity['name'],
            address=address,
            port=port,
            api_key=node_api_key((data / 'node.env').read_text()),
            server_ca=(data / 'certs/ssl_cert.pem').read_text(),
        ),
    )


if __name__ == '__main__':
    os.umask(0o077)
    action, first, *args = sys.argv[1:]
    if action == 'check':
        check(Path(first), *args)
    elif action == 'destination':
        check_destination(Path(first), *args)
    elif action == 'backup':
        backup(Path(first), Path(args[0]), *args[1:])
    elif action == 'restore-panel':
        restore_panel(Path(first), args[0])
    elif action == 'binding':
        print(json.dumps(build_binding(Path(first), args[0], int(args[1]))))
    elif action == 'unpack':
        print(json.dumps(unpack(Path(first), Path(args[0]), *args[1:])))
    else:
        sys.exit('Unknown archive action')
