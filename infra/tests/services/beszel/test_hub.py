import hashlib
import importlib.util
import json
import stat
from pathlib import Path
from unittest.mock import Mock

import pytest


source = Path(__file__).parents[3] / 'ansible/services/beszel-hub/hub.py'
spec = importlib.util.spec_from_file_location('hub', source)
hub = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hub)

CONFIG = dict(owner_email='owner@example.org', app_port=8090)
NAME = 'monitor@edge'
STATE = dict(automation=dict(id='bot'), owner='admin', key='ssh-ed25519 example')


class Records(hub.Hub):
    def __init__(self):
        self.systems = []
        self.fingerprints = []

    def request(self, path, body=None, method=None):
        if path == 'batch':
            system, binding = body['requests']
            assert system['url'] == '/api/collections/systems/records'
            assert binding['url'] == '/api/collections/fingerprints/records'
            self.systems.append(system['body'])
            self.fingerprints.append(dict(binding['body'], fingerprint=''))
        elif method == 'PATCH':
            assert path == 'collections/systems/records/' + self.systems[0]['id']
            self.systems[0].update(body)
        else:
            assert body is None
            return dict(items=getattr(self, path.split('/')[1]), totalPages=1)

    def act(self, action, identity=None, name=NAME, restore=False):
        return hub.agent_action(self, STATE, action, dict(name=name, identity=identity, restore=restore))


@pytest.fixture
def registered():
    api = Records()
    proposal = dict(system='a' * 15, token='b' * 48)
    result = hub.agent_action(api, STATE, 'register', dict(name=NAME, identity=None, proposal=proposal))
    assert result['changed']
    return api, result['identity']


def test_registration_retry_and_confirmation(registered, monkeypatch):
    api, identity = registered
    assert identity['fingerprint'] == ''
    assert set(api.systems[0]['users']) == {'admin', 'bot'}
    assert api.act('register', identity) == dict(changed=False, identity=identity)
    with pytest.raises(ValueError):
        api.act('register')
    api.fingerprints[0]['fingerprint'] = 'bound'
    monkeypatch.setattr(hub.time, 'sleep', lambda _: api.systems[0].update(status='up'))
    assert api.act('confirm', identity) == dict(changed=False, fingerprint='bound')
    assert len(api.systems) == len(api.fingerprints) == 1


def test_migration_refuses_a_live_source(registered):
    api, identity = registered
    identity['fingerprint'] = api.fingerprints[0]['fingerprint'] = 'original'
    api.systems[0]['status'] = 'up'
    for action in ('check', 'register'):
        with pytest.raises(ValueError, match='offline'):
            api.act(action, identity, 'monitor@new', True)
    assert api.systems[0]['name'] == NAME
    assert api.act('check', identity, NAME, True) == {'changed': False}


def test_restore_preflight_and_retry(registered):
    api, identity = registered
    identity['fingerprint'] = api.fingerprints[0]['fingerprint'] = 'original'
    target = 'monitor@new'
    with pytest.raises(ValueError):
        api.act('register', identity, target)
    assert api.act('check', identity, target, True) == {'changed': False}
    assert api.systems[0]['name'] == NAME
    migrated = api.act('register', identity, target, True)
    assert migrated == dict(changed=True, identity=dict(identity, name=target))
    assert api.systems[0]['host'] == target
    assert not api.act('register', identity, target, True)['changed']


@pytest.mark.parametrize('conflict', ['permissions', 'paused', 'missing', 'duplicate', 'token', 'key', 'fingerprint'])
def test_restore_refuses_untrusted_bindings(registered, conflict):
    api, identity = registered
    identity['fingerprint'] = api.fingerprints[0]['fingerprint'] = 'original'
    if conflict == 'permissions':
        api.systems[0]['users'].remove('admin')
    elif conflict == 'paused':
        api.systems[0]['status'] = 'paused'
    elif conflict == 'missing':
        api.fingerprints.clear()
    elif conflict == 'duplicate':
        api.systems.append(dict(name='other@edge', id='other'))
    else:
        identity[conflict] = 'different'
    for action in ('check', 'register'):
        with pytest.raises(ValueError):
            api.act(action, identity, 'other@edge', True)
    assert api.systems[0]['name'] == NAME


def test_bootstrap_recovers_lost_create_responses(tmp_path, monkeypatch):
    data = tmp_path / 'data'
    (data / 'hub').mkdir(parents=True)
    for file in ('data.db', 'id_ed25519'):
        (data / 'hub' / file).write_text('fixture')
    monkeypatch.setattr(hub.os, 'geteuid', lambda: 0)
    api = hub.Hub(8090)
    api.request = Mock(side_effect=[dict(firstRun=True), TimeoutError()])
    with pytest.raises(TimeoutError):
        hub.initialize(api, data, CONFIG)
    saved = json.loads((tmp_path / '.accounts').read_bytes())
    admin = dict(id='admin', role='admin')
    bot = dict(id='bot', role='user')
    duplicate = hub.HTTPError('http://localhost', 400, 'duplicate', {}, None)
    api.request = Mock(side_effect=[dict(firstRun=False), dict(token='admin', record=admin),
                                    dict(token='superuser', record={}), duplicate,
                                    dict(token='bot', record=bot), dict(token='bot', record=bot),
                                    dict(v='0.21.2', key=STATE['key'])])
    hub.initialize(api, data, CONFIG)
    assert json.loads((data / 'owner.json').read_bytes()) == saved['owner']
    assert json.loads((data / 'identity.json').read_bytes())['automation'] == dict(saved['automation'], id='bot')
    assert not (tmp_path / '.accounts').exists()


def test_bootstrap_separates_owner_and_refuses_partial_reinitialization(tmp_path, monkeypatch):
    data = tmp_path / 'data'
    (data / 'hub').mkdir(parents=True)
    for file in ('data.db', 'id_ed25519'):
        (data / 'hub' / file).write_text('fixture')
    monkeypatch.setattr(hub.os, 'geteuid', lambda: 0)
    api = hub.Hub(8090)
    admin = dict(id='admin', role='admin')
    bot = dict(id='bot', role='user')
    api.request = Mock(side_effect=[dict(firstRun=True), {}, dict(token='owner', record=admin),
                                    dict(token='superuser', record={}), bot, dict(token='automation', record=bot),
                                    dict(v='0.21.2', key=STATE['key'])])
    assert hub.initialize(api, data, CONFIG) == {'changed': True}
    owner = data / 'owner.json'
    identity = data / 'identity.json'
    assert stat.S_IMODE(owner.stat().st_mode) == stat.S_IMODE(identity.stat().st_mode) == 0o600
    assert json.loads(identity.read_text())['automation']['email'] == 'infrahub@mock.test'
    assert json.loads(owner.read_text())['password'] not in identity.read_text()
    identity.unlink()
    with pytest.raises(ValueError):
        hub.initialize(api, data, CONFIG)
    assert not identity.exists()


@pytest.mark.parametrize('config', [
    CONFIG,
    dict(CONFIG, agent_port=9443, app_url='http://localhost:8090'),
    dict(CONFIG, hub_url='https://agents.example.org'),
    dict(CONFIG, app_url='https://web.example.org', hub_url='https://agents.example.org'),
])
def test_endpoint_drift_requires_redeploy(tmp_path, config):
    env = tmp_path / '.env'
    lines = [f'COMPOSE_PROJECT_NAME=infrahub-{tmp_path.name}', 'APP_PORT=8090',
             'APP_URL=' + config.get('app_url', 'http://127.0.0.1:8090'), 'HUB_URL=' + config.get('hub_url', ''),
             f"AGENT_PORT={config.get('agent_port', 8091)}"]
    env.write_text('\n'.join(lines))
    hub.check_endpoints(tmp_path, config)
    for line in lines:
        env.write_text('\n'.join(lines).replace(line, line + '1'))
        with pytest.raises(ValueError, match='Deploy'):
            hub.check_endpoints(tmp_path, config)


def test_gateway_requires_pinned_ca_and_running_revisions(tmp_path):
    runtime = tmp_path / 'run'
    runtime.mkdir()
    (runtime / 'ca.pem').write_bytes(b'authority')
    state = dict(ca_sha256=hashlib.sha256(b'authority').hexdigest())
    (tmp_path / 'Caddyfile').write_bytes(b'policy')
    deployed = dict(CA_REVISION=state['ca_sha256'], POLICY_REVISION=hashlib.sha256(b'policy').hexdigest())
    active = [f'{name}={revision}' for name, revision in deployed.items()]
    hub.check_gateway(tmp_path, state, deployed, active)
    for revision in active:
        with pytest.raises(ValueError, match='revision'):
            hub.check_gateway(tmp_path, state, deployed, [revision])
    (runtime / 'ca.pem').write_bytes(b'untrusted')
    with pytest.raises(ValueError, match='authority'):
        hub.check_gateway(tmp_path, state, deployed, active)


def test_automation_login_rejects_privilege_drift():
    api = hub.Hub(8090)
    api.login = Mock(return_value=dict(id='bot', role='admin'))
    with pytest.raises(ValueError, match='automation'):
        api.authorize(STATE)


def test_no_adoption_or_following_links(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    (data / 'identity.json').symlink_to(tmp_path / 'missing')
    with pytest.raises(ValueError, match='Unsafe'):
        hub.run(None, tmp_path, 'ready', dict(config=CONFIG))
