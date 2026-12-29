import importlib.util
import json
from pathlib import Path
from unittest.mock import Mock

import pytest


source = Path(__file__).parents[3] / 'ansible/services/beszel-hub/hub.py'
spec = importlib.util.spec_from_file_location('hub', source)
hub = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hub)

CORRECTED = dict(owner_email='owner@example.org')


@pytest.fixture
def failed_creation(tmp_path, monkeypatch):
    data = tmp_path / 'data'
    (data / 'hub').mkdir(parents=True)
    for file in ('data.db', 'id_ed25519'):
        (data / 'hub' / file).write_text('fixture')
    monkeypatch.setattr(hub.os, 'geteuid', lambda: 0)
    api = Mock(spec=hub.Hub)
    api.first_run.return_value = True
    api.request.side_effect = TimeoutError()
    with pytest.raises(TimeoutError):
        hub.initialize(api, data, dict(owner_email='o..wner@example.org'))
    return api, data, tmp_path / '.accounts'


def test_correct_email_before_retrying_creation(failed_creation):
    api, data, pending = failed_creation
    expected = json.loads(pending.read_bytes())
    expected['owner']['email'] = CORRECTED['owner_email']
    with pytest.raises(TimeoutError):
        hub.initialize(api, data, CORRECTED)
    api.request.assert_called_with('beszel/create-user', expected['owner'])
    assert json.loads(pending.read_bytes()) == expected
    assert json.loads((data / 'owner.json').read_bytes()) == expected['owner']


@pytest.mark.parametrize('first_run', [False, None, 1])
def test_preserve_accounts_unless_hub_confirms_first_run(failed_creation, first_run):
    api, data, pending = failed_creation
    api.reset_mock()
    api.first_run.return_value = first_run
    saved = {file: file.read_bytes() for file in (pending, data / 'owner.json')}
    with pytest.raises(ValueError):
        hub.initialize(api, data, CORRECTED)
    api.request.assert_not_called()
    for file, content in saved.items():
        assert file.read_bytes() == content
