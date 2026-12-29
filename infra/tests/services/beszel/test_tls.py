import hashlib
import importlib.util
import json
import stat
import subprocess
from pathlib import Path

import pytest

source = Path(__file__).parents[3] / 'ansible/services/beszel-hub/tls.py'
spec = importlib.util.spec_from_file_location('tls', source)
tls = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tls)

IMAGE = 'caddy:test'


def legacy_ca(project, image):
    key = subprocess.run(['openssl', 'genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256'],
                         text=True, capture_output=True, check=True).stdout
    cert = subprocess.run([
        'openssl', 'req', '-new', '-x509', '-key', '/dev/stdin', '-days', '3650',
        '-subj', '/CN=infrahub-beszel', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
        '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ], input=key, text=True, capture_output=True, check=True).stdout
    return key, cert


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setattr(tls, 'generate_ca', legacy_ca)
    (tmp_path / 'data').mkdir(mode=0o700)
    identity = tmp_path / 'data/identity.json'
    identity.write_text(json.dumps(dict(owner='admin', key='hub-key')))
    identity.chmod(0o600)
    return tmp_path


def test_pinned_ca_and_private_runtime_pair(project):
    data, runtime = project / 'data', project / 'run'
    first = tls.prepare(project, IMAGE)
    ca = json.loads((data / 'ca.json').read_text())
    assert set(ca) == {'key', 'cert'}
    revision = hashlib.sha256(ca['cert'].encode()).hexdigest()
    assert first == dict(changed=True, revision=revision)
    assert json.loads((data / 'identity.json').read_text()) == dict(
        owner='admin', key='hub-key', ca_sha256=revision)
    assert {p.name for p in data.iterdir()} == {'identity.json', 'ca.json'}
    assert (runtime / 'ca.pem').read_text() == ca['cert']
    assert (runtime / 'ca.key').read_text() == ca['key']
    assert stat.S_IMODE(runtime.stat().st_mode) == 0o700
    for path in [*data.iterdir(), runtime / 'ca.pem', runtime / 'ca.key']:
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert tls.prepare(project, IMAGE) == dict(changed=False, revision=revision)


@pytest.mark.parametrize('missing', ['run', 'run/ca.key'])
def test_restore_rebuilds_runtime_from_persistent_ca(project, missing):
    first = tls.prepare(project, IMAGE)
    (project / missing).rename(project / 'old-runtime')
    assert tls.prepare(project, IMAGE) == first
    ca = json.loads((project / 'data/ca.json').read_text())
    assert (project / 'run/ca.pem').read_text() == ca['cert']
    assert (project / 'run/ca.key').read_text() == ca['key']
    assert not tls.prepare(project, IMAGE)['changed']


def snapshot(project):
    return {p.relative_to(project): (p.stat().st_mode, p.read_bytes()) for p in project.rglob('*') if p.is_file()}


def test_restore_allows_unbound_and_legacy_hubs_without_provisioning(project):
    before = snapshot(project)
    tls.check_restore(project)
    assert snapshot(project) == before

    tls.prepare(project, IMAGE)
    (project / 'run').rename(project / 'old-runtime')
    before = snapshot(project)
    tls.check_restore(project)
    assert snapshot(project) == before
    assert not (project / 'run').exists()


@pytest.mark.parametrize('damage', ['signature', 'bundle'])
def test_restore_rejects_invalid_root_even_with_matching_key_and_digest(project, damage):
    key, cert = legacy_ca(project, IMAGE)
    if damage == 'signature':
        cert = subprocess.check_output(['openssl', 'x509', '-badsig'], input=cert, text=True)
    else:
        cert += cert
    tls.publish(project / 'data/ca.json', json.dumps(dict(key=key, cert=cert)))
    identity = project / 'data/identity.json'
    state = json.loads(identity.read_text())
    state['ca_sha256'] = tls.digest(cert)
    tls.publish(identity, json.dumps(state))
    before = snapshot(project)
    with pytest.raises((ValueError, subprocess.CalledProcessError)):
        tls.check_restore(project)
    assert snapshot(project) == before


def assert_rejected_without_changes(project):
    before = snapshot(project)
    with pytest.raises(ValueError):
        tls.prepare(project, IMAGE)
    assert snapshot(project) == before


@pytest.mark.parametrize('name', ['ca.pem', 'ca.key'])
@pytest.mark.parametrize('damage', ['mismatch', 'unsafe'])
def test_refuse_untrusted_runtime_ca(project, name, damage):
    tls.prepare(project, IMAGE)
    path = project / 'run' / name
    if damage == 'unsafe':
        path.chmod(0o644)
    else:
        key, cert = legacy_ca(project, IMAGE)
        path.write_text(key if name == 'ca.key' else cert)
    assert_rejected_without_changes(project)


@pytest.mark.parametrize('damage', ['missing', 'unbound', 'mismatch', 'wrong_key'])
def test_invalid_binding_never_replaced(project, damage):
    tls.prepare(project, IMAGE)
    (project / 'run').rename(project / 'old-run')
    identity, ca = project / 'data/identity.json', project / 'data/ca.json'
    state = json.loads(identity.read_text())
    if damage == 'missing':
        ca.unlink()
    elif damage == 'unbound':
        del state['ca_sha256']
    elif damage == 'mismatch':
        state['ca_sha256'] = '0' * 64
    else:
        key, _ = legacy_ca(project, IMAGE)
        ca.write_text(json.dumps(dict(json.loads(ca.read_text()), key=key)))
    identity.write_text(json.dumps(state))
    assert_rejected_without_changes(project)


def interrupt(project, monkeypatch, after):
    publish = tls.publish

    def interrupted(path, content):
        publish(path, content)
        if path.name == after:
            raise OSError('interrupted')

    with monkeypatch.context() as patch:
        patch.setattr(tls, 'publish', interrupted)
        with pytest.raises(OSError, match='interrupted'):
            tls.prepare(project, IMAGE)


@pytest.mark.parametrize('after', ['.tls-ca-init', 'ca.json', 'identity.json'])
def test_retry_ca_transaction(project, monkeypatch, after):
    interrupt(project, monkeypatch, after)
    marker = project / '.tls-ca-init'
    ca = project / 'data/ca.json'
    original = ca.read_bytes() if ca.exists() else None
    assert stat.S_IMODE(marker.stat().st_mode) == 0o600
    assert tls.prepare(project, IMAGE)['changed']
    if original is not None:
        assert ca.read_bytes() == original
    assert not marker.exists()
    assert not tls.prepare(project, IMAGE)['changed']


@pytest.mark.parametrize('damage', ['orphan', 'identity', 'ca', 'unsafe', 'internal', 'ca.pem', 'ca.key'])
def test_reject_unverified_ca_recovery(project, monkeypatch, damage):
    interrupt(project, monkeypatch, 'ca.json')
    marker = project / '.tls-ca-init'
    identity, ca = project / 'data/identity.json', project / 'data/ca.json'
    if damage == 'orphan':
        marker.unlink()
    elif damage == 'identity':
        identity.write_text('{"owner":"other"}')
    elif damage == 'ca':
        transaction = json.loads(marker.read_text())
        transaction['ca_sha256'] = '0' * 64
        marker.write_text(json.dumps(transaction))
    elif damage == 'unsafe':
        marker.chmod(0o644)
    elif damage == 'internal':
        tls.publish(project / '.env', 'HUB_URL=\n')
    else:
        (project / 'run').mkdir(mode=0o700, exist_ok=True)
        field = 'key' if damage == 'ca.key' else 'cert'
        tls.publish(project / 'run' / damage, json.loads(ca.read_text())[field])
    assert_rejected_without_changes(project)
