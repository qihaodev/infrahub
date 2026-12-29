import subprocess
import sys
from pathlib import Path

import pytest


SCRIPT = Path(__file__).resolve().parents[3] / 'ansible/services/cliproxyapi/init.py'


def run(action, project):
    return subprocess.run([sys.executable, SCRIPT, action, project], capture_output=True)


def test_private_bootstrap_and_redeploy(tmp_path):
    project = tmp_path / 'proxy'
    result = run('create', project)
    assert result.returncode == 0, result.stderr
    assert not result.stdout and not result.stderr
    assert (project / 'data/auths').is_dir()
    for path in (project, *project.rglob('*')):
        assert path.stat().st_mode & 0o077 == 0

    key = (project / 'credentials/management-key').read_text()
    config = project / 'data/config.yaml'
    initial = config.read_text()
    assert len(key) >= 32 and f'secret-key: "{key}"' in initial
    client_key = initial.split('api-keys:\n    - "')[1].split('"')[0]
    assert len(client_key) >= 32 and client_key != key

    edited = initial.replace(key, 'hashed').replace(client_key, 'rotated')
    config.write_text(edited)
    assert run('check', project).returncode == 0
    assert config.read_text() == edited
    assert (project / 'credentials/management-key').read_text() == key


@pytest.mark.parametrize('missing', ['data/config.yaml', 'credentials/management-key', 'data/auths'])
def test_incomplete_project_is_never_reseeded(tmp_path, missing):
    project = tmp_path / 'proxy'
    assert run('create', project).returncode == 0
    path = project / missing
    if path.is_dir():
        path.rmdir()
    else:
        path.unlink()
    assert run('check', project).returncode != 0
    assert run('create', project).returncode != 0
    assert not path.exists()


def test_managed_project_can_be_identified_after_state_loss(tmp_path):
    project = tmp_path / 'proxy'
    assert run('create', project).returncode == 0
    (project / 'data/config.yaml').unlink()
    compose = project / 'compose.yml'
    env = project / '.env'
    compose.write_text('services:\n  cliproxyapi:\n')
    env.write_text('COMPOSE_PROJECT_NAME=infrahub-proxy\n')
    for path in (compose, env):
        path.chmod(0o600)
    assert run('identify', project).returncode == 0
    assert run('check', project).returncode != 0
    env.write_text('COMPOSE_PROJECT_NAME=infrahub-other\n')
    assert run('identify', project).returncode != 0


@pytest.mark.parametrize('unsafe', ['permissions', 'hardlink', 'panel-link'])
def test_reject_unsafe_state(tmp_path, unsafe):
    project = tmp_path / 'proxy'
    assert run('create', project).returncode == 0
    key = project / 'credentials/management-key'
    if unsafe == 'permissions':
        key.chmod(0o644)
    elif unsafe == 'hardlink':
        (tmp_path / 'copy').hardlink_to(key)
    else:
        (project / 'data/static').symlink_to(tmp_path)
    assert run('check', project).returncode != 0
