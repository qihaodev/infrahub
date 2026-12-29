"""Caddy storage snapshots. Deployment configuration stays on the destination."""
import hashlib
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

ARCHIVE = 'backup.tar.gz'
MANIFEST = 'manifest.json'


def check_project(project, container, restore_digest=None):
    if project.is_symlink() or not project.is_dir():
        raise ValueError('Missing or unsafe Caddy directory')
    env = project / '.env'
    compose = project / 'compose.yml'
    for path in (env, compose):
        if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
            raise ValueError('Missing or unsafe managed project file')
    names = [line for line in env.read_text().splitlines() if line.startswith('COMPOSE_PROJECT_NAME=')]
    if names != [f'COMPOSE_PROJECT_NAME={container}']:
        raise ValueError('Unexpected Compose project name')
    if restore_digest is not None and checksum(compose) != restore_digest:
        raise ValueError('Unexpected Compose definition for replacement')

    # Replacement can repair missing state, but must not follow even dangling links.
    for name in ('data', 'conf', 'conf/Caddyfile'):
        try:
            info = (project / name).lstat()
        except FileNotFoundError:
            if restore_digest is not None:
                continue
            raise ValueError(f'Missing Caddy path: {name}') from None
        if name == 'conf/Caddyfile':
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError('Unsafe Caddyfile')
        elif not stat.S_ISDIR(info.st_mode):
            raise ValueError(f'Unsafe Caddy directory: {name}')


def checksum(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def add_data(tar, path, name):
    info = path.lstat()
    if stat.S_ISDIR(info.st_mode):
        tar.add(path, arcname=name, recursive=False)
        for child in path.iterdir():
            add_data(tar, child, name + '/' + child.name)
    elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
        tar.add(path, arcname=name, recursive=False)
    else:
        raise ValueError('Unsafe Caddy storage entry')


def capture(stream, project, container, manifest):
    with tarfile.open(fileobj=stream, mode='w:gz', compresslevel=1) as tar:
        data = json.dumps(manifest).encode()
        entry = tarfile.TarInfo(MANIFEST)
        entry.size = len(data)
        tar.addfile(entry, io.BytesIO(data))
        subprocess.run(['docker', 'stop', container], check=True, stdout=subprocess.DEVNULL)
        try:
            add_data(tar, project / 'data', 'data')
        finally:
            subprocess.run(['docker', 'start', container], check=True, stdout=subprocess.DEVNULL)


def backup(project, store, container, host, image):
    check_project(project, container)
    now = datetime.now(timezone.utc)
    snapshot = now.strftime('%Y%m%dT%H%M%SZ-') + uuid.uuid4().hex[:12]
    manifest = dict(format=1, implementation='caddy', service=project.name, id=snapshot,
                    time=now.isoformat(), source=host, image=image)
    if store.is_symlink():
        raise ValueError('Unsafe snapshot store')
    store.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=store) as tmp:
        publish = Path(tmp) / 'publish'
        publish.mkdir(mode=0o700)
        path = publish / ARCHIVE
        with path.open('xb') as stream:
            capture(stream, project, container, manifest)
        (publish / (ARCHIVE + '.sha256')).write_text(f'{checksum(path)}  {ARCHIVE}\n')
        unpack(publish, Path(tmp) / 'verify', image)
        publish.rename(store / snapshot)
    return {'id': snapshot, 'path': str(store / snapshot / ARCHIVE)}


def read_manifest(tar, image):
    entry = tar.next()
    if (not entry or entry.name != MANIFEST or not entry.isreg() or entry.issparse()
            or not 0 < entry.size <= 65536):
        raise ValueError('Missing or unsafe Caddy manifest')
    with tar.extractfile(entry) as stream:
        manifest = json.load(stream)
    if (not isinstance(manifest, dict) or manifest.get('implementation') != 'caddy'
            or manifest.get('format') != 1 or manifest.get('image') != image):
        raise ValueError('Incompatible implementation, format or image')
    origin = {key: manifest.get(key) for key in ('service', 'source', 'id')}
    if not all(isinstance(value, str) and value for value in origin.values()):
        raise ValueError('Invalid snapshot origin')
    return origin


def storage_entries(tar):
    seen = set()
    while (entry := tar.next()) is not None:
        parts = entry.name.split('/')
        if (parts[0] != 'data' or any(part in ('', '.', '..') for part in parts)
                or entry.name in seen or entry.issparse() or not (entry.isdir() or entry.isreg())
                or entry.size < 0 or (entry.isdir() and entry.size != 0)
                or (entry.name == 'data' and not entry.isdir())):
            raise ValueError('Unsafe or duplicate Caddy storage entry')
        seen.add(entry.name)
        yield entry
    if 'data' not in seen:
        raise ValueError('Missing Caddy data directory')


def unpack(source, staging, image):
    path = source / ARCHIVE
    sidecar = source / (ARCHIVE + '.sha256')
    if source.is_symlink() or any(p.is_symlink() or not p.is_file() for p in (path, sidecar)):
        raise ValueError('Missing or unsafe snapshot')
    fields = sidecar.read_text().split(maxsplit=1)
    if not fields or fields[0] != checksum(path):
        raise ValueError('Archive checksum mismatch')
    with tarfile.open(path, 'r:gz') as tar:
        origin = read_manifest(tar, image)
        staging.mkdir(mode=0o700)
        for entry in storage_entries(tar):
            target = staging / entry.name
            if entry.isdir():
                target.mkdir(mode=0o700)
            else:
                with tar.extractfile(entry) as src, target.open('xb') as dest:
                    os.fchmod(dest.fileno(), 0o600)
                    shutil.copyfileobj(src, dest)
    return origin


if __name__ == '__main__':
    os.umask(0o077)
    action, source, *args = sys.argv[1:]
    if action in ('check', 'identify'):
        check_project(Path(source), *args)
    else:
        destination, *args = args
        operation = {'backup': backup, 'unpack': unpack}[action]
        print(json.dumps(operation(Path(source), Path(destination), *args)))
