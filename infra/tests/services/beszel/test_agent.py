import importlib.util
from pathlib import Path

import pytest


source = Path(__file__).parents[3] / 'ansible/services/beszel-agent/agent.py'
spec = importlib.util.spec_from_file_location('beszel_agent', source)
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)

NAME = 'sensor@edge'
HUB = 'monitor@gateway'


@pytest.fixture
def pending(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    state = dict(agent.binding(data, NAME, HUB, 'new')['proposal'], name=NAME, key='public', fingerprint='')
    assert agent.install(data, state, NAME, HUB)
    return data


def test_interrupted_install_reuses_private_proposal(tmp_path, monkeypatch):
    data = tmp_path / 'data'
    data.mkdir()
    request = agent.binding(data, NAME, HUB, 'new')
    assert not list(data.iterdir())
    path = tmp_path / '.registration.json'
    assert path.stat().st_mode & 0o777 == 0o600
    with pytest.raises(ValueError):
        agent.binding(data, NAME, 'other@gateway', 'new')
    state = dict(request['proposal'], name=NAME, key='public', fingerprint='')
    with pytest.raises(ValueError):
        agent.install(data, dict(state, token='different'), NAME, HUB)
    with monkeypatch.context() as patch:
        def interrupt(*args):
            raise InterruptedError

        patch.setattr(agent, 'save', interrupt)
        with pytest.raises(InterruptedError):
            agent.install(data, state, NAME, HUB)
    assert agent.binding(data, NAME, HUB, 'new') == request
    assert agent.install(data, state, NAME, HUB)
    assert not path.exists()
    assert agent.binding(data, NAME, HUB, 'new') == dict(identity=dict(state, hub=HUB), proposal=None)


def test_partial_install_refuses_conflicting_credentials(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    request = agent.binding(data, NAME, HUB, 'new')
    state = dict(request['proposal'], name=NAME, key='public', fingerprint='')
    (data / 'auth').mkdir()
    key = data / 'auth/key'
    key.write_text('other')
    with pytest.raises(ValueError, match='Inconsistent'):
        agent.install(data, state, NAME, HUB)
    assert key.read_text() == 'other'
    assert not (data / 'identity.json').exists()


def test_first_connection_is_retryable_but_not_migratable(pending):
    state = agent.load(pending, NAME, HUB, False)
    assert not agent.install(pending, state, NAME, HUB)
    with pytest.raises(ValueError, match='unconfirmed'):
        agent.load(pending, NAME, HUB, True)
    (pending / 'agent/fingerprint').write_text('local')
    with pytest.raises(ValueError, match='differ'):
        agent.confirm(pending, 'remote')
    assert agent.confirm(pending, 'local')
    assert not agent.confirm(pending, 'local')


@pytest.mark.parametrize('field', ['key', 'token', 'system'])
def test_restore_only_changes_references(pending, field):
    (pending / 'agent/fingerprint').write_text('local')
    agent.confirm(pending, 'local')
    target = ('other@edge', 'monitor@new')
    with pytest.raises(ValueError, match='requires restore'):
        agent.load(pending, *target, False)
    state = agent.load(pending, *target, True)
    with pytest.raises(ValueError, match='different system'):
        agent.install(pending, {**state, field: 'changed'}, *target)
    assert agent.install(pending, state, *target)
    assert agent.load(pending, *target, False) == dict(state, name=target[0], hub=target[1])
