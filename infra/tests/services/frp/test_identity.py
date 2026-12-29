import importlib.util
import json
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

SOURCE = Path(__file__).parents[3] / 'ansible/services/__frp'


def module(name):
    spec = importlib.util.spec_from_file_location(name, SOURCE / (name + '.py'))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


identity = module('identity')
with patch.dict(sys.modules, identity=identity):
    runtime = module('runtime')


@pytest.fixture
def pair(tmp_path):
    gateway, client = tmp_path / 'relay', tmp_path / 'client'
    identity.prepare(gateway, 'frps', 'relay@gateway', '-', False)
    server = gateway / 'data/identity.json'
    local = client / 'data/identity.json'
    request = identity.prepare(client, 'frpc', 'app@one', 'relay@gateway', False)
    issued = identity.authorize(server, request, 'app@one')
    assert issued['changed']
    response = issued['response']
    assert set(response) == {'cert', 'ca', 'token'}
    identity.accept(local, 'app@one', 'relay@gateway', response)
    return server, local


def test_idempotent_enrollment_and_renewal(pair, monkeypatch):
    server, local = pair
    initial = local.read_bytes()
    client = local.parents[1]
    request = identity.prepare(client, 'frpc', 'app@one', 'relay@gateway', False)
    assert not request['changed']
    assert identity.authorize(server, request, 'app@one') == {'changed': False, 'response': {}}
    assert not identity.accept(local, 'app@one', 'relay@gateway', {})['changed']
    assert initial == local.read_bytes()
    monkeypatch.setattr(identity, 'RENEW_SECONDS', 400 * 86400)
    request = identity.prepare(client, 'frpc', 'app@one', 'relay@gateway', False)
    issued = identity.authorize(server, request, 'app@one')
    assert not issued['changed']
    assert identity.accept(local, 'app@one', 'relay@gateway', issued['response'])['changed']
    renewed = identity.load(local, 'frpc')
    assert renewed['cert'] != json.loads(initial)['cert']
    assert renewed['key'] == json.loads(initial)['key']
    admin = json.loads(initial)['admin']
    assert admin['password'] != renewed['token']
    assert renewed['admin']['password'] == admin['password']
    assert renewed['admin']['cert'] != admin['cert']


def test_gateway_reports_creation_and_renewal_only(tmp_path, monkeypatch):
    args = (tmp_path / 'relay', 'frps', 'relay@gateway', '-', False)
    assert identity.prepare(*args)['changed']
    assert not identity.prepare(*args)['changed']
    monkeypatch.setattr(identity, 'RENEW_SECONDS', 400 * 86400)
    assert identity.prepare(*args)['changed']


@pytest.mark.parametrize('certificate', ['frps', 'frpc', 'admin'])
def test_validation_reports_only_renewal_signal_without_changing_identity(pair, monkeypatch, certificate):
    server, local = pair
    path = server if certificate == 'frps' else local
    state = json.loads(path.read_text())
    command = [sys.executable, SOURCE / 'identity.py', 'validate', state['component'], path]
    for days, expected in [(31, ''), (29, 'renew\n')]:
        monkeypatch.setattr(identity, 'CERT_DAYS', days)
        if certificate == 'admin':
            del state['admin']['cert']
            identity.prepare_admin(state)
        else:
            purpose = 'serverAuth' if certificate == 'frps' else 'clientAuth'
            state['cert'] = identity.issue(json.loads(server.read_text()), identity.request(state['key']), purpose)
        identity.save(path, state)
        before = path.read_bytes()
        result = subprocess.run(command, check=True, text=True, capture_output=True)
        assert (result.stdout, result.stderr) == (expected, '')
        assert path.read_bytes() == before


def test_gateway_rejects_unexpected_enrollment_name_before_registration(pair, tmp_path):
    server, _ = pair
    original = server.read_bytes()
    request = identity.prepare(tmp_path / 'other', 'frpc', 'other@one', 'relay@gateway', False)
    with pytest.raises(ValueError, match='declared instance'):
        identity.authorize(server, request, 'app@one')
    assert server.read_bytes() == original


def test_replacement_requires_matching_managed_project(pair):
    _, local = pair
    project = local.parents[1]
    with pytest.raises(ValueError, match='Compose project'):
        identity.check_destination(project, 'frpc', 'app@one')
    (project / '.env').write_text('COMPOSE_PROJECT_NAME=infrahub-client\n')
    (project / 'compose.yml').touch()
    with pytest.raises(ValueError, match='implementation'):
        identity.check_destination(project, 'frps', 'app@one')
    with pytest.raises(ValueError, match='instance'):
        identity.check_destination(project, 'frpc', 'app@two')
    identity.check_destination(project, 'frpc', 'app@one')


def test_interrupted_restore_only_accepts_retry_for_staged_destination(pair):
    _, local = pair
    project = local.parents[1]
    (project / '.restore-target').write_text('app@two')
    identity.check_destination(project, 'frpc', 'app@two')
    with pytest.raises(ValueError, match='Compose project'):
        identity.check_destination(project, 'frpc', 'app@three')
    with pytest.raises(ValueError, match='implementation'):
        identity.check_destination(project, 'frps', 'app@two')


def test_restore_requires_original_trust_and_rebinds_only_on_accept(pair):
    server, local = pair
    client = local.parents[1]
    admin = identity.load(local, 'frpc')['admin']
    with pytest.raises(ValueError, match='restore'):
        identity.prepare(client, 'frpc', 'app@two', 'alias@gateway', False)
    request = identity.prepare(client, 'frpc', 'app@two', 'alias@gateway', True)
    original = server.read_bytes()
    for mismatch in ({'trust': 'wrong'}, {'previous': 'unregistered@one'}):
        with pytest.raises(ValueError, match='Unrecognized'):
            identity.authorize(server, {**request, **mismatch}, 'app@two', readonly=True)
    identity.authorize(server, request, 'app@two', readonly=True)
    assert server.read_bytes() == original
    issued = identity.authorize(server, request, 'app@two')
    assert issued == {'changed': True, 'response': {}}
    identity.accept(local, 'app@two', 'alias@gateway', issued['response'])
    restored = identity.load(local, 'frpc')
    assert restored['server'] == 'alias@gateway'
    assert restored['admin'] == admin


def test_refuse_missing_or_conflicting_keys(pair, tmp_path):
    server, local = pair
    impostor = identity.prepare(tmp_path / 'other', 'frpc', 'app@one', 'relay@gateway', False)
    with pytest.raises(ValueError, match='already registered'):
        identity.authorize(server, impostor, 'app@one')
    local.unlink()
    with pytest.raises(FileNotFoundError):
        identity.prepare(local.parents[1], 'frpc', 'app@one', 'relay@gateway', False)


def test_invalid_gateway_registration_cannot_be_restored(pair):
    server, _ = pair
    state = json.loads(server.read_text())
    state['clients']['app@one'] = 'truncated'
    identity.save(server, state)
    with pytest.raises(ValueError, match='client records'):
        identity.load(server, 'frps')


@pytest.mark.parametrize('drift', ['running_revision', 'config.json'])
def test_gateway_preflight_checks_running_revision(tmp_path, monkeypatch, drift):
    project = tmp_path / 'relay'
    identity.prepare(project, 'frps', 'relay@gateway', '-', False)
    config = dict(bind_port=7000, allow_ports=[18000])
    monkeypatch.setattr(runtime.os, 'chown', lambda *_: None)
    files = runtime.render(project, 'frps', config, {})
    revision = runtime.write_runtime(project, files)['revision']
    with patch.object(runtime, 'running_revision', return_value=revision):
        runtime.check_runtime(project, files)
        if drift == 'running_revision':
            config['allow_ports'].append(18001)
            files = runtime.render(project, 'frps', config, {})
            runtime.write_runtime(project, files)
        else:
            target = project / 'run/config.json'
            target.chmod(0o600)
            target.write_text('{}')
        with pytest.raises(ValueError, match='deploy frps first'):
            runtime.check_runtime(project, files)


def test_native_configs_expose_only_runtime_file_paths(pair):
    server, local = pair
    config = dict(server_addr='relay.example.org', bind_port=7000, allow_ports=[18000, '19000-19999'])
    state = identity.load(server, 'frps')
    settings = runtime.configuration('frps', config, {}, state)
    assert settings['proxyBindAddr'] == '127.0.0.1'
    assert settings['allowPorts'] == [{'single': 18000}, {'start': 19000, 'end': 19999}]
    assert settings['transport']['tls']['force']
    assert state['token'] not in json.dumps(settings)
    assert 'PRIVATE KEY' not in json.dumps(settings)
    proxy = dict(name='web', local_ip='127.0.0.1', local_port=80, remote_port=18000)
    settings = runtime.configuration('frpc', dict(admin_port=7401, proxies=[proxy]), config, identity.load(local, 'frpc'))
    admin = settings['webServer']
    assert (admin['addr'], admin['port']) == ('127.0.0.1', 7401)
    assert admin['tls']['certFile'] == '/etc/frp/admin.pem'
    assert 'PRIVATE KEY' not in json.dumps(settings)
    assert settings['serverAddr'] == config['server_addr']
    assert settings['transport']['tls']['serverName'] == identity.SERVER_NAME
    assert settings['proxies'][0]['remotePort'] == 18000
