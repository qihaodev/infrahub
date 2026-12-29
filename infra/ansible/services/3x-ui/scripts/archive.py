"""3x-ui archive format v1. Invoked by the service playbooks with system Python."""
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

DATA = ('db', 'cert', 'acme')
DATABASE = 'db/x-ui.db'
DATABASE_SIDECARS = {DATABASE + suffix for suffix in ('-wal', '-shm', '-journal')}
ARCHIVE = 'backup.tar.gz'


def checksum(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def verify(path, sidecar):
    fields = sidecar.read_text().split()
    if not fields or not re.fullmatch('[0-9a-f]{64}', fields[0]) or checksum(path) != fields[0]:
        raise ValueError('archive checksum mismatch')


def open_database(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError('missing or invalid x-ui.db')
    return sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)


def check_database(path):
    db = open_database(path)
    try:
        if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
            raise ValueError('SQLite integrity check failed')
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").fetchone():
            raise ValueError('not a panel database: missing users table')
    finally:
        db.close()


def snapshot_database(source, snapshot):
    with closing(open_database(source)) as database, closing(sqlite3.connect(snapshot)) as copy:
        database.backup(copy)
    check_database(snapshot)


def add_data(archive, root, name):
    path = root / name
    if path.is_symlink() or not (path.is_dir() or path.is_file()):
        raise ValueError(f'unsupported backup entry: {name}')
    if name == DATABASE or name in DATABASE_SIDECARS:
        return
    archive.add(path, arcname=name, recursive=False)
    if path.is_dir():
        for child in sorted(path.iterdir()):
            add_data(archive, root, name + '/' + child.name)


def backup(project, store, host, image):
    now = datetime.now(timezone.utc)
    snapshot = now.strftime('%Y%m%dT%H%M%SZ-') + uuid.uuid4().hex[:12]
    store.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=store) as tmp:
        tmp = Path(tmp)
        publish = tmp / 'publish'
        publish.mkdir(mode=0o700)
        snapshot_db = tmp / 'snapshot.db'
        snapshot_database(project / DATABASE, snapshot_db)
        manifest = dict(format=1, implementation='3x-ui', service=project.name, id=snapshot,
                        time=now.isoformat(), source=host, image=image)
        (tmp / 'manifest.json').write_text(json.dumps(manifest))
        path = publish / ARCHIVE
        with tarfile.open(path, 'w:gz', dereference=True) as archive:
            archive.add(tmp / 'manifest.json', arcname='manifest.json')
            for name in DATA:
                add_data(archive, project, name)
            archive.add(snapshot_db, arcname=DATABASE)
        (publish / (ARCHIVE+'.sha256')).write_text(f'{checksum(path)}  {ARCHIVE}\n')
        publish.rename(store / snapshot)
    print(json.dumps({'id': snapshot, 'path': str(store / snapshot / ARCHIVE)}))


def validate_entry(entry, seen):
    parts = entry.name.split('/')
    if any(part in ('', '.', '..') for part in parts):
        raise ValueError(f'invalid archive entry: unsafe path {entry.name!r}')
    if parts[0] not in DATA and entry.name != 'manifest.json':
        raise ValueError(f'invalid archive entry: unexpected path {entry.name!r}')
    if entry.name in seen:
        raise ValueError(f'invalid archive entry: duplicate {entry.name!r}')
    if not (entry.isdir() or entry.isreg()) or entry.issparse():
        raise ValueError(f'invalid archive entry: unsupported type for {entry.name!r}')


def unpack(path, staging):
    seen = set()
    with tarfile.open(path, 'r:gz') as archive:
        for entry in archive:
            validate_entry(entry, seen)
            seen.add(entry.name)
            target = staging / entry.name
            if entry.isdir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(entry) as src, target.open('xb') as dest:
                    shutil.copyfileobj(src, dest)
                target.chmod(entry.mode & 0o700)
    if seen & DATABASE_SIDECARS:
        raise ValueError('unexpected SQLite sidecar in snapshot')


def managed_panels(project):
    name = 'infrahub-' + project.name
    ids = set()
    # A conflicting container can share the name or directory but not the project label.
    for selector in (f'label=com.docker.compose.project={name}', f'name=^/{name}$',
                     f'label=com.docker.compose.project.working_dir={project}'):
        ids.update(subprocess.check_output(
            ['docker', 'ps', '--all', '--quiet', '--no-trunc', '--filter', selector], text=True
        ).split())
    if not ids:
        return []
    panels = json.loads(subprocess.check_output(['docker', 'container', 'inspect', *sorted(ids)]))
    for panel in panels:
        config = panel['Config']
        labels = config.get('Labels') or {}
        mounts = {mount['Destination']: mount['Source'] for mount in panel['Mounts']
                  if mount['Type'] == 'bind'}
        if (panel['Name'] != '/' + name or labels.get('com.docker.compose.project') != name
                or labels.get('com.docker.compose.service') != 'x-ui'
                or labels.get('com.docker.compose.project.working_dir') != str(project)
                or labels.get('com.docker.compose.project.config_files') != str(project / 'compose.yml')
                or not re.match(r'^ghcr\.io/mhsanaei/3x-ui[:@]', config['Image'])
                or mounts.get('/etc/x-ui') != str(project / 'db')
                or mounts.get('/root/cert') != str(project / 'cert')
                or mounts.get('/root/.acme.sh') != str(project / 'acme')):
            raise ValueError(f'refusing unmanaged container {panel["Id"]} for {project}')
    return panels


def check_target(project, policy, has_definition):
    panels = managed_panels(project)
    check_destination(project, replace=policy in ('deploy', 'replace'), managed=has_definition or bool(panels))
    if policy == 'deploy':
        for name in DATA:
            if (project / name).is_symlink():
                raise ValueError(f'unsafe data directory: {project / name}')
    return [panel['Id'] for panel in panels if panel['State']['Running']]


def check_destination(project, replace=False, managed=False):
    if project.is_symlink() or (project.exists() and not project.is_dir()):
        raise ValueError(f'unsafe project directory: {project}')
    if not project.exists():
        return
    for path in project.iterdir():
        if path.name == 'data' or (path.name != 'compose.yml' and re.fullmatch(
                r'(docker-)?compose(\.override)?\.ya?ml', path.name)):
            raise ValueError(f'unexpected project entry: {path}')
        if path.name in ('.env', 'compose.yml') and (path.is_symlink() or not path.is_file()):
            raise ValueError(f'unsafe project file: {path}')
    env = project / '.env'
    if env.exists():
        expected = f'INFRAHUB_SERVICE={project.name}'.encode()
        for line in env.read_bytes().splitlines():
            if line != expected and re.match(rb'\s*(?:export\s+)?INFRAHUB_SERVICE\s*=', line):
                raise ValueError(f'conflicting service in {env}')
    if replace:
        if not managed and any(project.iterdir()):
            raise ValueError(f'refusing unmanaged project: {project}')
        return
    for name in DATA:
        dest = project / name
        if dest.is_symlink() or (dest.exists() and (not dest.is_dir() or any(dest.iterdir()))):
            raise ValueError(f'refusing non-empty or unsafe destination: {dest}')


def preserve_extras(project, candidate):
    check_destination(project)
    # Compose owns these two files; everything else outside the empty data directories stays.
    for path in project.iterdir():
        if path.name not in (*DATA, '.env', 'compose.yml'):
            subprocess.run(['cp', '-a', '--', path, candidate], check=True)


def restore(path, sidecar, project, image):
    verify(path, sidecar)
    check_destination(project)
    project.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=project) as tmp:
        staging = Path(tmp)
        unpack(path, staging)
        manifest = json.loads((staging / 'manifest.json').read_text())
        service = manifest.get('service')
        if (manifest.get('format') != 1 or manifest.get('image') != image
                or not isinstance(service, str) or not re.fullmatch('[a-z0-9][a-z0-9_-]*', service)
                or manifest.get('implementation') != '3x-ui'):
            raise ValueError('incompatible format, service or image in manifest')
        if not all((staging / name).is_dir() for name in DATA):
            raise ValueError('missing data directories')
        check_database(staging / DATABASE)
        print(json.dumps({key: manifest.get(key) for key in ('service', 'source', 'id')}))
        install_validated_data(staging, project)


def install_validated_data(staging, project):
    installed = []
    for name in DATA:
        try:
            (staging / name).replace(project / name)
        except OSError as error:
            raise RuntimeError(
                f'Failed to install {project / name}. Installed directories: '
                f'{", ".join(installed) or "none"}. Inspect {project} before retrying.'
            ) from error
        installed.append(name)


if __name__ == '__main__':
    os.umask(0o077)
    action, *args = sys.argv[1:]
    if action == 'backup':
        project, store, host, image = args
        backup(Path(project), Path(store), host, image)
    elif action == 'preserve':
        preserve_extras(*map(Path, args))
    elif action == 'check-target':
        directory, policy, definition = args
        print(json.dumps(check_target(Path(directory), policy, definition == 'managed')))
    elif action == 'restore':
        archive, sidecar, project, image = args
        restore(Path(archive), Path(sidecar), Path(project), image)
    else:
        sys.exit('unknown archive action')
