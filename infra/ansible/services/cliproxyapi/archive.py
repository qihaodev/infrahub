"""CLIProxyAPI snapshots contain persistent state, never the deployment definition."""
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
DIRECTORIES = {'data', 'data/auths', 'credentials'}
FILES = {'data/config.yaml', 'data/auths/kv.db', 'credentials/management-key'}


def checksum(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def copy_state(project, staging, name):
    source = project / name
    target = staging / name
    info = source.lstat()
    if stat.S_ISDIR(info.st_mode) and name not in FILES:
        target.mkdir(mode=0o700)
        for child in source.iterdir():
            copy_state(project, staging, name + '/' + child.name)
    elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and name not in DIRECTORIES:
        shutil.copyfile(source, target)
    else:
        raise ValueError('Unsafe CLIProxyAPI storage entry')


def capture(project, staging, container):
    for directory in (project, project / 'data', project / 'credentials'):
        if not stat.S_ISDIR(directory.lstat().st_mode):
            raise ValueError('Unsafe CLIProxyAPI directory')
    staging.mkdir(mode=0o700)
    for name in ('data', 'credentials'):
        (staging / name).mkdir(mode=0o700)
    subprocess.run(['docker', 'stop', container], check=True, stdout=subprocess.DEVNULL)
    try:
        for name in ('data/config.yaml', 'data/auths', 'credentials/management-key'):
            copy_state(project, staging, name)
    finally:
        subprocess.run(['docker', 'start', container], check=True, stdout=subprocess.DEVNULL)


def backup(project, store, container, host, image):
    now = datetime.now(timezone.utc)
    snapshot = now.strftime('%Y%m%dT%H%M%SZ-') + uuid.uuid4().hex[:12]
    manifest = dict(format=1, implementation='cliproxyapi', service=project.name, id=snapshot,
                    time=now.isoformat(), source=host, image=image)
    if store.is_symlink():
        raise ValueError('Unsafe snapshot store')
    store.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=store) as tmp:
        staging = Path(tmp) / 'state'
        capture(project, staging, container)
        publish = Path(tmp) / 'publish'
        publish.mkdir(mode=0o700)
        path = publish / ARCHIVE
        with tarfile.open(path, 'x:gz') as tar:
            data = json.dumps(manifest).encode()
            entry = tarfile.TarInfo(MANIFEST)
            entry.size = len(data)
            tar.addfile(entry, io.BytesIO(data))
            for name in ('data', 'credentials'):
                tar.add(staging / name, arcname=name)
        (publish / (ARCHIVE + '.sha256')).write_text(f'{checksum(path)}  {ARCHIVE}\n')
        unpack(publish, Path(tmp) / 'verify', image)
        publish.rename(store / snapshot)
    return {'id': snapshot, 'path': str(store / snapshot / ARCHIVE)}


def read_manifest(tar, image):
    entry = tar.next()
    if (not entry or entry.name != MANIFEST or not entry.isreg() or entry.issparse()
            or not 0 < entry.size <= 65536):
        raise ValueError('Missing or unsafe CLIProxyAPI manifest')
    with tar.extractfile(entry) as stream:
        manifest = json.load(stream)
    if (not isinstance(manifest, dict) or manifest.get('implementation') != 'cliproxyapi'
            or manifest.get('format') != 1 or manifest.get('image') != image):
        raise ValueError('Incompatible implementation, format or image')
    origin = {key: manifest.get(key) for key in ('service', 'source', 'id')}
    if not all(isinstance(value, str) and value for value in origin.values()):
        raise ValueError('Invalid snapshot origin')
    return origin


def storage_entries(tar):
    seen = set()
    while (entry := tar.next()) is not None:
        name = entry.name
        if (name in seen or any(part in ('', '.', '..') for part in name.split('/'))
                or entry.issparse() or not (entry.isdir() or entry.isreg())
                or entry.size < 0 or (entry.isdir() and entry.size != 0)):
            raise ValueError('Unsafe or duplicate CLIProxyAPI storage entry')
        if name in DIRECTORIES:
            if not entry.isdir():
                raise ValueError('Expected a storage directory')
        elif name in FILES:
            if not entry.isreg() or not entry.size:
                raise ValueError('Expected a nonempty storage file')
        elif not name.startswith('data/auths/'):
            raise ValueError('Unexpected CLIProxyAPI storage entry')
        seen.add(name)
        yield entry
    if (DIRECTORIES | FILES) - seen:
        raise ValueError('Missing required CLIProxyAPI state')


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
    action, source, destination, *args = sys.argv[1:]
    operation = {'backup': backup, 'unpack': unpack}[action]
    print(json.dumps(operation(Path(source), Path(destination), *args)))
