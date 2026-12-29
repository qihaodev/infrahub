import importlib.util
from pathlib import Path

import pytest


source = Path(__file__).parents[3] / 'ansible/services/beszel-hub/hub.py'
spec = importlib.util.spec_from_file_location('hub', source)
hub = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hub)

STATE = dict(automation=dict(id='bot'), owner='owner', key='ssh-ed25519 example')
PROPOSAL = dict(system='a' * 15, token='b' * 48)


class Records(hub.Hub):
    def __init__(self):
        self.systems = []
        self.fingerprints = []

    def records(self, collection):
        return iter(getattr(self, collection))

    def request(self, path, body):
        assert path == 'batch'
        system, binding = body['requests']
        self.systems.append(system['body'])
        self.fingerprints.append(dict(binding['body'], fingerprint=''))

    def register(self, proposal=PROPOSAL, name='sensor@edge'):
        payload = dict(name=name, identity=None, proposal=proposal)
        return hub.agent_action(self, STATE, 'register', payload)


@pytest.mark.parametrize('proposal', [None, dict(PROPOSAL, token='short'), dict(PROPOSAL, system='invalid')])
def test_invalid_proposal_cannot_create_system(proposal):
    api = Records()
    with pytest.raises(ValueError):
        api.register(proposal)
    assert not api.systems and not api.fingerprints


def test_lost_registration_response_is_recoverable():
    api = Records()
    assert api.register()['changed']
    identity = dict(PROPOSAL, name='sensor@edge', key=STATE['key'], fingerprint='')
    assert api.register() == dict(changed=False, identity=identity)
    assert len(api.systems) == len(api.fingerprints) == 1


def test_no_adoption_or_token_reuse():
    api = Records()
    api.register()
    for proposal in (None, dict(PROPOSAL, system='c' * 15), dict(PROPOSAL, token='d' * 48)):
        with pytest.raises(ValueError):
            api.register(proposal)
    with pytest.raises(ValueError):
        api.register(dict(PROPOSAL, system='c' * 15), name='other@edge')
    api.fingerprints[0]['fingerprint'] = 'bound'
    with pytest.raises(ValueError):
        api.register()
    assert len(api.systems) == len(api.fingerprints) == 1
