"""Publish and stage FRP identity snapshots without copying generated runtime files."""
import hashlib
import io
import json
import os
import sys
import tarfile
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

ARCHIVE = 'backup.tar.gz'
IDENTITY = 'data/identity.json'
MANIFEST = 'manifest.json'
MAX_SIZE = 1024 * 1024


def checksum(archive):
    digest = hashlib.sha256()
    with archive.open('rb') as stream:
        for block in iter(lambda: stream.read(65536), b''):
            digest.update(block)
    return digest.hexdigest()


def read_identity(project):
    identity = project / IDENTITY
    if project.is_symlink() or identity.parent.is_symlink() or identity.is_symlink() or not identity.is_file():
        raise ValueError('Missing or unsafe FRP identity')
    # A concurrent atomic replacement must not mix one version’s size with another’s contents.
    with identity.open('rb') as stream:
        data = stream.read(MAX_SIZE + 1)
    if not 0 < len(data) <= MAX_SIZE:
        raise ValueError('Invalid identity size')
    return data


def backup(project, store, component, host, image):
    identity = read_identity(project)
    now = datetime.now(timezone.utc)
    snapshot = now.strftime('%Y%m%dT%H%M%SZ-') + uuid.uuid4().hex[:12]
    manifest = dict(format=1, service=project.name, implementation=component, source=host,
                    image=image, id=snapshot, time=now.isoformat())
    store.mkdir(mode=0o700, parents=True, exist_ok=True)
    store.chmod(0o700)
    with tempfile.TemporaryDirectory(dir=store) as tmp:
        publish = Path(tmp) / 'publish'
        publish.mkdir(mode=0o700)
        archive = publish / ARCHIVE
        with tarfile.open(archive, 'w:gz') as tar:
            for name, data in [(MANIFEST, json.dumps(manifest).encode()), (IDENTITY, identity)]:
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                entry.mode = 0o600
                tar.addfile(entry, io.BytesIO(data))
        (publish / (ARCHIVE + '.sha256')).write_text(f'{checksum(archive)}  {ARCHIVE}\n')
        verify = Path(tmp) / 'verify'
        unpack(publish, verify, component, image)
        if read_identity(verify) != identity:
            raise ValueError('Identity verification failed')
        publish.rename(store / snapshot)
    return {'id': snapshot, 'path': str(store / snapshot / ARCHIVE)}


def unpack(source, staging, component, image):
    archive = source / ARCHIVE
    sidecar = source / (ARCHIVE + '.sha256')
    if source.is_symlink() or any(p.is_symlink() or not p.is_file() for p in (archive, sidecar)):
        raise ValueError('Missing or unsafe snapshot')
    # backup-pull --output rewrites the filename in the sidecar.
    fields = sidecar.read_text().split(maxsplit=1)
    if not fields or fields[0] != checksum(archive):
        raise ValueError('Archive checksum mismatch')
    expected = {MANIFEST, IDENTITY}
    files = {}
    with tarfile.open(archive, 'r:gz') as tar:
        for entry in tar:
            if (entry.name not in expected or not entry.isreg() or entry.issparse()
                    or not 0 < entry.size <= MAX_SIZE):
                raise ValueError('Unexpected, duplicate or unsafe archive entry')
            expected.remove(entry.name)
            with tar.extractfile(entry) as stream:
                files[entry.name] = stream.read()
    if expected:
        raise ValueError('Incomplete backup')
    manifest = json.loads(files[MANIFEST])
    if (manifest.get('implementation'), manifest.get('format'), manifest.get('image')) != (component, 1, image):
        raise ValueError('Incompatible implementation, format or image')
    origin = {key: manifest[key] for key in ('service', 'source', 'id')}
    staging.mkdir(mode=0o700)
    (staging / 'data').mkdir(mode=0o700)
    with (staging / IDENTITY).open('xb') as identity:
        os.fchmod(identity.fileno(), 0o600)
        identity.write(files[IDENTITY])
    return origin


if __name__ == '__main__':
    os.umask(0o077)
    action, source, destination, *args = sys.argv[1:]
    operation = {'backup': backup, 'unpack': unpack}[action]
    print(json.dumps(operation(Path(source), Path(destination), *args)))
