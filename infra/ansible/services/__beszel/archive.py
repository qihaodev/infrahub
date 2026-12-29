"""Publish and stage Beszel persistent state without generated Compose files."""
import hashlib
import io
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

HUB = 'beszel-hub'
AGENT = 'beszel-agent'
ARCHIVE = 'backup.tar.gz'
MANIFEST = 'manifest.json'
IDENTITY = 'data/identity.json'
HUB_CA = 'data/ca.json'
AGENT_FILES = {'fingerprint': 'data/agent/fingerprint', 'key': 'data/auth/key', 'token': 'data/auth/token'}
REQUIRED = {HUB: {IDENTITY, 'data/hub/data.db', 'data/hub/id_ed25519'}, AGENT: {IDENTITY, *AGENT_FILES.values()}}
INSTANCE = re.compile(r'[a-z0-9][a-z0-9_-]*@[A-Za-z0-9][A-Za-z0-9._-]*')
MAX_METADATA = 1024 * 1024


def checksum(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def allowed(name, component):
    if name in REQUIRED[component]:
        return True
    if component != HUB:
        return False
    if name in {'data/owner.json', HUB_CA}:
        return True
    return name.startswith('data/hub/') and not {'', '.', '..'}.intersection(name.split('/'))


def persistent_files(project, component, *, pending=False):
    data = project / 'data'
    if project.is_symlink() or data.is_symlink() or not data.is_dir():
        raise ValueError('Missing or unsafe Beszel data directory')
    files = {}
    for path in data.rglob('*'):
        name = path.relative_to(project).as_posix()
        if path.is_symlink():
            raise ValueError('Unsafe link in Beszel data')
        if path.is_dir():
            continue
        if not path.is_file() or path.stat().st_nlink != 1 or not allowed(name, component):
            raise ValueError('Unexpected or unsafe Beszel data file')
        files[name] = path
    required = REQUIRED[component]
    if pending and component == AGENT:
        required = required - {AGENT_FILES['fingerprint']}
    if not required <= files.keys():
        raise ValueError('Incomplete Beszel data')
    return files


def read_object(path):
    if path.stat().st_size > MAX_METADATA:
        raise ValueError('Oversized metadata')
    value = json.loads(path.read_bytes())
    if not isinstance(value, dict) or not value:
        raise ValueError('Expected a nonempty JSON object')
    return value


def validate_hub_ca(path, state):
    if not path.exists() and 'ca_sha256' not in state:
        return
    if not path.is_file() or 'ca_sha256' not in state:
        raise ValueError('Incomplete Hub CA identity')
    ca = read_object(path)
    if set(ca) != {'cert', 'key'} or not all(isinstance(value, str) for value in ca.values()):
        raise ValueError('Invalid Hub CA metadata')
    cert = ca['cert'].encode()
    if hashlib.sha256(cert).hexdigest() != state['ca_sha256']:
        raise ValueError('Hub CA certificate checksum mismatch')
    try:
        public = subprocess.check_output(
            ['openssl', 'x509', '-inform', 'PEM', '-pubkey', '-noout'], input=cert, stderr=subprocess.PIPE)
        key_public = subprocess.check_output(
            ['openssl', 'pkey', '-inform', 'PEM', '-pubout', '-passin', 'pass:'],
            input=ca['key'].encode(), stderr=subprocess.PIPE)
    except subprocess.CalledProcessError as error:
        raise ValueError('Invalid Hub CA certificate or private key') from error
    if public != key_public:
        raise ValueError('Hub CA certificate and private key do not match')


def validate_identity(project, component, instance=None, *, pending=False, owner_email=None):
    state = read_object(project / IDENTITY)
    if component == HUB:
        automation = state.get('automation')
        if (not state.get('owner') or not state.get('owner_email') or not state.get('key')
                or not isinstance(automation, dict) or not all(automation.get(k) for k in ('id', 'email', 'password'))):
            raise ValueError('Incomplete Hub identity')
        if owner_email is not None and state['owner_email'] != owner_email:
            raise ValueError('Hub owner email differs from the declaration')
        # Only deploy may resume an interrupted CA publication. tls.py verifies
        # the transaction against both the original identity and the certificate.
        transaction = project / '.tls-ca-init'
        if pending and transaction.is_file() and 'ca_sha256' not in state:
            info = transaction.lstat()
            if transaction.is_symlink() or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise ValueError('Unsafe Hub CA transaction')
            intent = read_object(transaction)
            digest = hashlib.sha256(json.dumps(state, sort_keys=True, separators=(',', ':')).encode())
            if intent.get('identity_sha256') != digest.hexdigest():
                raise ValueError('Unexpected CA initialization identity')
            if (project / HUB_CA).exists():
                state['ca_sha256'] = intent['ca_sha256']
        validate_hub_ca(project / HUB_CA, state)
        owner = project / 'data/owner.json'
        if owner.exists():
            read_object(owner)
        signing_key = project / 'data/hub/id_ed25519'
        try:
            public = subprocess.check_output(
                ['ssh-keygen', '-y', '-P', '', '-f', signing_key], text=True, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as error:
            raise ValueError('Invalid Hub signing key') from error
        if public.split()[:2] != state['key'].split()[:2]:
            raise ValueError('Unexpected Hub signing key')
        return
    unconfirmed = pending and state.get('fingerprint') == ''
    for key in ('name', 'hub', 'system', *AGENT_FILES):
        if key == 'fingerprint' and unconfirmed:
            continue
        if not isinstance(state.get(key), str) or not state[key].strip():
            raise ValueError('Incomplete Agent identity')
    if (not INSTANCE.fullmatch(state['name']) or not INSTANCE.fullmatch(state['hub'])
            or instance is not None and state['name'] != instance):
        raise ValueError('Unexpected Agent binding')
    for key, name in AGENT_FILES.items():
        if key == 'fingerprint' and unconfirmed:
            continue
        path = project / name
        if path.stat().st_size > MAX_METADATA:
            raise ValueError('Oversized Agent identity file')
        value = path.read_text()
        if (value.strip() if key == 'fingerprint' else value) != state[key]:
            raise ValueError('Inconsistent Agent identity')


def check_database(path, state):
    owner = state['owner']
    automation = state['automation']
    if (not all(isinstance(value, str) and value.strip() for value in
                (owner, state['owner_email'], automation['id'], automation['password']))
            or owner == automation['id'] or automation['email'] != 'infrahub@mock.test'
            or state['owner_email'].lower() == automation['email']):
        raise ValueError('Invalid Hub account identity')
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {'users', 'systems', 'fingerprints'} <= tables or db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
            raise ValueError('Invalid Beszel Hub database')
        # The owner may rotate the bootstrap password independently of the snapshot.
        accounts = db.execute('SELECT id, lower(email), role FROM users WHERE id IN (?, ?)',
                              (owner, automation['id'])).fetchall()
        expected = {(owner, state['owner_email'].lower(), 'admin'),
                    (automation['id'], automation['email'], 'user')}
        if len(accounts) != 2 or set(accounts) != expected:
            raise ValueError('Unexpected Hub database accounts')


def destination(project, component, instance, owner_email=None, *, pending=False):
    if component == HUB and not owner_email:
        raise ValueError('Missing Hub owner email declaration')
    persistent_files(project, component, pending=pending)
    marker = project / '.restore-target'
    # Failed cutovers can still carry the source Agent name until deployment completes.
    if not marker.is_symlink() and marker.is_file() and marker.read_text().strip() == instance:
        validate_identity(project, component, owner_email=owner_email)
        return
    validate_identity(project, component, instance, pending=pending, owner_email=owner_email)
    env = project / '.env'
    compose = project / 'compose.yml'
    if any(p.is_symlink() or not p.is_file() for p in (env, compose)):
        raise ValueError('Missing or unsafe managed Compose project')
    if f'COMPOSE_PROJECT_NAME=infrahub-{project.name}' not in env.read_text().splitlines():
        raise ValueError('Unexpected Compose project name')


def prepare_deploy(project, component, instance, owner_email, binding):
    marker = project / '.bootstrap'
    intent = dict(component=component, instance=instance, owner=owner_email, hub=binding)
    if not os.path.lexists(project):
        # Publish ownership and empty data together, before any remote registration.
        project.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=project.parent) as tmp:
            staged = Path(tmp) / 'project'
            staged.mkdir(mode=0o700)
            (staged / 'data').mkdir(mode=0o700)
            (staged / marker.name).write_text(json.dumps(intent))
            staged.rename(project)
        return 'new'
    if not os.path.lexists(marker):
        destination(project, component, instance, owner_email, pending=True)
        return 'existing'
    data = project / 'data'
    for path in (project, marker, data):
        info = path.lstat()
        if path.is_symlink() or info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise ValueError('Unsafe initialization path')
    recorded = read_object(marker) if marker.is_file() else {}
    if component == HUB:
        # Before account creation the email can be corrected. Once created,
        # initialize or validate_identity enforces the original owner.
        intent['owner'] = recorded.get('owner')
    if recorded != intent or not data.is_dir():
        raise ValueError('Initialization belongs to another deployment')
    if any(p.is_symlink() for p in project.rglob('*')):
        raise ValueError('Unsafe initialization link')
    if not (project / IDENTITY).exists():
        return 'new'
    # A completed registration can precede .env, Compose startup and confirmation.
    persistent_files(project, component, pending=True)
    validate_identity(project, component, instance, owner_email=owner_email, pending=True)
    return 'existing'


def backup(project, store, component, host, image):
    files = persistent_files(project, component)
    now = datetime.now(timezone.utc)
    snapshot = now.strftime('%Y%m%dT%H%M%SZ-') + uuid.uuid4().hex[:12]
    manifest = dict(format=1, service=project.name, implementation=component, source=host,
                    image=image, id=snapshot, time=now.isoformat())
    if store.is_symlink():
        raise ValueError('Unsafe backup store')
    store.mkdir(mode=0o700, parents=True, exist_ok=True)
    store.chmod(0o700)
    with tempfile.TemporaryDirectory(dir=store) as tmp:
        publish = Path(tmp) / 'publish'
        publish.mkdir(mode=0o700)
        archive = publish / ARCHIVE
        with tarfile.open(archive, 'w:gz') as tar:
            payload = json.dumps(manifest).encode()
            entry = tarfile.TarInfo(MANIFEST)
            entry.mode = 0o600
            entry.size = len(payload)
            tar.addfile(entry, io.BytesIO(payload))
            for name, path in files.items():
                tar.add(path, arcname=name, recursive=False)
        (publish / (ARCHIVE + '.sha256')).write_text(f'{checksum(archive)}  {ARCHIVE}\n')
        unpack(publish, Path(tmp) / 'verify', component, image)
        publish.rename(store / snapshot)
    return {'id': snapshot, 'path': str(store / snapshot / ARCHIVE)}


def read_manifest(tar, component, image):
    entry = tar.next()
    if not entry or entry.name != MANIFEST or not entry.isreg() or entry.issparse() or not 0 < entry.size <= MAX_METADATA:
        raise ValueError('Missing or unsafe manifest')
    with tar.extractfile(entry) as stream:
        manifest = json.load(stream)
    if (manifest.get('implementation'), manifest.get('format'), manifest.get('image')) != (component, 1, image):
        raise ValueError('Incompatible implementation, format or image')
    if not INSTANCE.fullmatch(manifest['service'] + '@' + manifest['source']) or not re.fullmatch(
            r'\d{8}T\d{6}Z-[a-f0-9]{12}', manifest['id']):
        raise ValueError('Invalid snapshot origin')
    return {key: manifest[key] for key in ('service', 'source', 'id')}


def unpack(source, staging, component, image, owner_email=None):
    archive = source / ARCHIVE
    sidecar = source / (ARCHIVE + '.sha256')
    if source.is_symlink() or any(p.is_symlink() or not p.is_file() for p in (archive, sidecar)):
        raise ValueError('Missing or unsafe snapshot')
    # backup-pull --output rewrites the filename in the sidecar.
    fields = sidecar.read_text().split(maxsplit=1)
    if not fields or fields[0] != checksum(archive):
        raise ValueError('Archive checksum mismatch')
    with tarfile.open(archive, 'r:gz') as tar:
        origin = read_manifest(tar, component, image)
        staging.mkdir(mode=0o700)
        seen = set()
        while (entry := tar.next()) is not None:
            if (entry.name in seen or not allowed(entry.name, component) or not entry.isreg()
                    or entry.issparse() or entry.size < 0):
                raise ValueError('Unexpected, duplicate or unsafe archive entry')
            if entry.size > shutil.disk_usage(staging).free:
                raise ValueError('Insufficient staging space')
            seen.add(entry.name)
            target = staging / entry.name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with tar.extractfile(entry) as src, target.open('xb') as dest:
                os.fchmod(dest.fileno(), 0o600)
                shutil.copyfileobj(src, dest)
    if not REQUIRED[component] <= seen:
        raise ValueError('Incomplete backup')
    validate_identity(staging, component, origin['service'] + '@' + origin['source'], owner_email=owner_email)
    if component == HUB:
        check_database(staging / 'data/hub/data.db', read_object(staging / IDENTITY))
    return origin


if __name__ == '__main__':
    os.umask(0o077)
    action, source, *args = sys.argv[1:]
    if action == 'deploy':
        print(prepare_deploy(Path(source), *args))
    elif action == 'destination':
        destination(Path(source), *args)
    else:
        operation = {'backup': backup, 'unpack': unpack}[action]
        print(json.dumps(operation(Path(source), Path(args[0]), *args[1:])))
