import hashlib
import importlib.util
import io
import json
import sqlite3
import stat
import subprocess
import tarfile
from contextlib import closing
from pathlib import Path

import pytest


script = Path(__file__).resolve().parents[3] / 'ansible/services/__beszel/archive.py'
spec = importlib.util.spec_from_file_location('beszel_archive', script)
archive = importlib.util.module_from_spec(spec)
spec.loader.exec_module(archive)


@pytest.fixture
def agent(tmp_path):
    project = tmp_path / 'sensor'
    data = project / 'data'
    (data / 'agent').mkdir(parents=True)
    (data / 'auth').mkdir()
    identity = dict(name='sensor@source', hub='monitor@server', system='fixture',
                    token='example', key='public', fingerprint='a' * 48)
    (data / 'identity.json').write_text(json.dumps(identity))
    (data / 'agent/fingerprint').write_text(identity['fingerprint'])
    for key in ('token', 'key'):
        (data / 'auth' / key).write_text(identity[key])
    return project


@pytest.fixture
def hub(tmp_path):
    project = tmp_path / 'monitor'
    data = project / 'data'
    (data / 'hub').mkdir(parents=True)
    signing_key = data / 'hub/id_ed25519'
    subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', signing_key], check=True)
    public = signing_key.with_suffix('.pub')
    state = dict(owner='owner', owner_email='owner@example.org', key=public.read_text().strip(),
                 automation=dict(id='bot', email='infrahub@mock.test', password='fixture'))
    (data / 'identity.json').write_text(json.dumps(state))
    public.unlink()
    with closing(sqlite3.connect(data / 'hub/data.db')) as db:
        for table in ('systems', 'fingerprints'):
            db.execute(f'CREATE TABLE {table} (id TEXT)')
        db.execute('CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, role TEXT, password TEXT)')
        db.executemany('INSERT INTO users VALUES (?, ?, ?, ?)', [
            ('owner', 'owner@example.org', 'admin', 'rotated'),
            ('bot', 'infrahub@mock.test', 'user', 'hash'),
        ])
        db.commit()
    return project


def test_only_resume_reserved_bootstrap_for_original_binding(tmp_path):
    project = tmp_path / 'agent'
    args = (project, archive.AGENT, 'agent@edge', '')
    assert archive.prepare_deploy(*args, 'hub@server') == 'new'
    assert archive.prepare_deploy(*args, 'hub@server') == 'new'
    with pytest.raises(ValueError):
        archive.prepare_deploy(*args, 'hub@other')
    (project / '.bootstrap').unlink()
    with pytest.raises(ValueError):
        archive.prepare_deploy(*args, 'hub@server')


def test_hub_reservation_allows_email_correction_but_not_a_new_instance(tmp_path):
    project = tmp_path / 'monitor'
    args = (project, archive.HUB, 'monitor@server')
    assert archive.prepare_deploy(*args, 'wrong@example.org', '') == 'new'
    assert archive.prepare_deploy(*args, 'correct@example.org', '') == 'new'
    with pytest.raises(ValueError, match='another deployment'):
        archive.prepare_deploy(project, archive.HUB, 'monitor@other', 'correct@example.org', '')


def test_deploy_alone_can_resume_a_matching_ca_transaction(hub_with_ca):
    project = hub_with_ca
    identity = project / archive.IDENTITY
    state = json.loads(identity.read_bytes())
    fingerprint = state.pop('ca_sha256')
    identity.write_text(json.dumps(state))
    marker = project / '.tls-ca-init'
    digest = hashlib.sha256(json.dumps(state, sort_keys=True, separators=(',', ':')).encode())
    marker.write_text(json.dumps(dict(identity_sha256=digest.hexdigest(), ca_sha256=fingerprint)))
    marker.chmod(0o600)
    archive.validate_identity(project, archive.HUB, pending=True)
    with pytest.raises(ValueError, match='Incomplete Hub CA identity'):
        archive.validate_identity(project, archive.HUB)
    identity.write_text(json.dumps(dict(state, owner='another')))
    with pytest.raises(ValueError, match='initialization identity'):
        archive.validate_identity(project, archive.HUB, pending=True)


def test_reject_different_signing_key(hub):
    key = hub / 'data/hub/id_ed25519'
    key.unlink()
    subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', key], check=True)
    with pytest.raises(ValueError, match='Unexpected Hub signing key'):
        publish(hub, archive.HUB)


def generate_key():
    return subprocess.check_output(
        ['openssl', 'genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256'], text=True)


@pytest.fixture
def hub_with_ca(hub):
    key = generate_key()
    cert = subprocess.check_output(
        ['openssl', 'req', '-new', '-x509', '-key', '/dev/stdin', '-subj', '/CN=fixture'], input=key, text=True)
    (hub / 'data/ca.json').write_text(json.dumps(dict(key=key, cert=cert)))
    identity = hub / 'data/identity.json'
    state = json.loads(identity.read_text())
    state['ca_sha256'] = hashlib.sha256(cert.encode()).hexdigest()
    identity.write_text(json.dumps(state))
    return hub


def publish(project, component):
    result = archive.backup(project, project.parent / 'store', component, 'source', 'image:v1')
    return Path(result['path'])


@pytest.mark.parametrize('component', ['beszel-hub', 'beszel-agent'])
def test_round_trip_only_private_persistent_state(tmp_path, agent, hub, component):
    project = agent if component == 'beszel-agent' else hub
    (project / '.env').write_text('generated')
    path = publish(project, component)
    path.with_suffix('.gz.sha256').write_text(f'{archive.checksum(path)}  custom.tar.gz\n')
    staging = tmp_path / 'stage'
    origin = archive.unpack(path.parent, staging, component, 'image:v1')
    assert origin == {'service': project.name, 'source': 'source', 'id': path.parent.name}
    expected = {p.relative_to(project) for p in (project / 'data').rglob('*') if p.is_file()}
    assert {p.relative_to(staging) for p in staging.rglob('*') if p.is_file()} == expected
    for name in expected:
        assert (staging / name).read_bytes() == (project / name).read_bytes()
        assert stat.S_IMODE((staging / name).stat().st_mode) == 0o600


def test_hub_ca_round_trip(tmp_path, hub_with_ca):
    path = publish(hub_with_ca, 'beszel-hub')
    staging = tmp_path / 'stage'
    archive.unpack(path.parent, staging, 'beszel-hub', 'image:v1')
    ca = staging / 'data/ca.json'
    assert ca.read_bytes() == (hub_with_ca / 'data/ca.json').read_bytes()
    assert stat.S_IMODE(ca.stat().st_mode) == 0o600


@pytest.mark.parametrize('missing', ['ca.json', 'ca_sha256'])
def test_hub_rejects_partial_ca(hub_with_ca, missing):
    data = hub_with_ca / 'data'
    if missing == 'ca.json':
        (data / missing).unlink()
    else:
        identity = data / 'identity.json'
        state = json.loads(identity.read_text())
        del state[missing]
        identity.write_text(json.dumps(state))
    with pytest.raises(ValueError, match='Incomplete Hub CA'):
        publish(hub_with_ca, 'beszel-hub')


@pytest.mark.parametrize(('field', 'error'), [('cert', 'checksum'), ('key', 'do not match')])
def test_hub_rejects_changed_ca(hub_with_ca, field, error):
    path = hub_with_ca / 'data/ca.json'
    ca = json.loads(path.read_text())
    ca[field] = ca['cert'].rstrip('\n') if field == 'cert' else generate_key()
    path.write_text(json.dumps(ca))
    with pytest.raises(ValueError, match=error):
        publish(hub_with_ca, 'beszel-hub')


def test_agent_rejects_ca_file(agent):
    (agent / 'data/ca.json').write_text('{}')
    with pytest.raises(ValueError, match='Unexpected'):
        publish(agent, 'beszel-agent')


def test_hub_preserves_optional_delivery_and_nested_storage(hub):
    (hub / 'data/owner.json').write_text('{"email":"owner@example.org","password":"initial"}')
    storage = hub / 'data/hub/storage'
    storage.mkdir()
    (storage / 'attachment').write_text('fixture')
    with tarfile.open(publish(hub, 'beszel-hub')) as tar:
        assert {'data/owner.json', 'data/hub/storage/attachment'} <= set(tar.getnames())


@pytest.mark.parametrize('change', [
    "UPDATE users SET id='other' WHERE id='owner'",
    "UPDATE users SET id='other' WHERE id='bot'",
    "UPDATE users SET role='user' WHERE id='owner'",
    "UPDATE users SET role='admin' WHERE id='bot'",
    "UPDATE users SET email='other@example.org' WHERE id='owner'",
    "UPDATE users SET email='other@example.org' WHERE id='bot'",
])
def test_hub_rejects_database_account_drift(hub, change):
    with closing(sqlite3.connect(hub / 'data/hub/data.db')) as db:
        db.execute(change)
        db.commit()
    with pytest.raises(ValueError, match='database accounts'):
        publish(hub, archive.HUB)
    assert not list(hub.parent.glob('store/*/backup.tar.gz'))


def test_hub_rejects_substituted_automation_email_even_when_database_matches(hub):
    identity = hub / archive.IDENTITY
    state = json.loads(identity.read_text())
    state['automation']['email'] = 'other@example.org'
    identity.write_text(json.dumps(state))
    with closing(sqlite3.connect(hub / 'data/hub/data.db')) as db:
        db.execute("UPDATE users SET email='other@example.org' WHERE id='bot'")
        db.commit()
    with pytest.raises(ValueError, match='account identity'):
        publish(hub, archive.HUB)


def test_unrelated_database_not_published(hub):
    with closing(sqlite3.connect(hub / 'data/hub/data.db')) as db:
        db.execute('DROP TABLE fingerprints')
    with pytest.raises(ValueError, match='database'):
        publish(hub, 'beszel-hub')
    assert not list(hub.parent.glob('store/*/backup.tar.gz'))


@pytest.mark.parametrize('file', ['auth/key', 'auth/token', 'agent/fingerprint'])
def test_inconsistent_agent_not_published(agent, file):
    (agent / 'data' / file).write_text('different')
    with pytest.raises(ValueError, match='Inconsistent'):
        publish(agent, 'beszel-agent')
    assert not list(agent.parent.glob('store/*/backup.tar.gz'))


def test_linked_directory_not_published(agent):
    auth = agent / 'data/auth'
    auth.rename(agent / 'outside')
    auth.symlink_to(agent / 'outside')
    with pytest.raises(ValueError, match='link'):
        publish(agent, 'beszel-agent')


def test_restore_refuses_different_owner_before_cutover(tmp_path, hub):
    path = publish(hub, 'beszel-hub')
    with pytest.raises(ValueError, match='owner email'):
        archive.unpack(path.parent, tmp_path / 'stage', 'beszel-hub', 'image:v1', 'different@example.org')


@pytest.mark.parametrize('interrupted', [False, True])
def test_replacement_requires_the_existing_hub_owner(hub, interrupted):
    instance = 'monitor@target'
    if interrupted:
        (hub / '.restore-target').write_text(instance)
    else:
        (hub / 'compose.yml').touch()
        (hub / '.env').write_text('COMPOSE_PROJECT_NAME=infrahub-monitor\n')
    archive.destination(hub, archive.HUB, instance, 'owner@example.org')
    for owner in (None, 'different@example.org'):
        with pytest.raises(ValueError, match='owner email'):
            archive.destination(hub, archive.HUB, instance, owner)


def test_only_deploy_accepts_an_agent_awaiting_first_connection(agent):
    (agent / 'compose.yml').touch()
    (agent / '.env').write_text('COMPOSE_PROJECT_NAME=infrahub-sensor\n')
    identity = agent / 'data/identity.json'
    identity.write_text(json.dumps(dict(json.loads(identity.read_text()), fingerprint='')))
    (agent / 'data/agent/fingerprint').unlink()
    archive.destination(agent, 'beszel-agent', 'sensor@source', pending=True)
    with pytest.raises(ValueError, match='Incomplete'):
        publish(agent, 'beszel-agent')


def test_replacement_requires_managed_project_and_matching_instance(agent):
    with pytest.raises(ValueError, match='Compose'):
        archive.destination(agent, 'beszel-agent', 'sensor@source')
    (agent / 'compose.yml').touch()
    (agent / '.env').write_text('COMPOSE_PROJECT_NAME=infrahub-sensor\n')
    archive.destination(agent, 'beszel-agent', 'sensor@source')
    with pytest.raises(ValueError, match='binding'):
        archive.destination(agent, 'beszel-agent', 'sensor@other')


def test_wrong_image_and_checksum_rejected_before_staging(tmp_path, agent):
    path = publish(agent, 'beszel-agent')
    staging = tmp_path / 'stage'
    with pytest.raises(ValueError, match='Incompatible'):
        archive.unpack(path.parent, staging, 'beszel-agent', 'image:v2')
    path.write_bytes(b'broken')
    with pytest.raises(ValueError, match='checksum'):
        archive.unpack(path.parent, staging, 'beszel-agent', 'image:v1')
    assert not staging.exists()


@pytest.mark.parametrize('member', ['data/hub/../../../outside', 'data/hub/link', 'data/identity.json', 'missing'])
def test_reject_unsafe_duplicate_or_missing_entries(tmp_path, hub, member):
    path = publish(hub, 'beszel-hub')
    with tarfile.open(path) as tar:
        files = {entry.name: tar.extractfile(entry).read() for entry in tar}
    if member == 'missing':
        del files['data/hub/id_ed25519']
    with tarfile.open(path, 'w:gz') as tar:
        for name, payload in files.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(payload)
            tar.addfile(entry, io.BytesIO(payload))
        if member != 'missing':
            entry = tarfile.TarInfo(member)
            if member.endswith('link'):
                entry.type = tarfile.SYMTYPE
                entry.linkname = '../../../outside'
            tar.addfile(entry)
    path.with_suffix('.gz.sha256').write_text(archive.checksum(path))
    with pytest.raises(ValueError, match='Incomplete' if member == 'missing' else 'unsafe'):
        archive.unpack(path.parent, tmp_path / 'stage', 'beszel-hub', 'image:v1')
    assert not (tmp_path / 'outside').exists()
