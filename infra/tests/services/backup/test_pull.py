import json
import os
import subprocess
import sys
from pathlib import Path

import pytest


PLAYBOOK = Path(__file__).resolve().parents[3] / 'ansible/backup/pull.yml'
ARCHIVE = 'backup.tar.gz'
SIDECAR = ARCHIVE + '.sha256'


def pull(tmp_path, *, root):
    variables = dict(
        ansible_connection='local', ansible_become=False, ansible_python_interpreter=sys.executable,
        backup_store=str(tmp_path / 'published'), pull_tmp=str(tmp_path / 'copies'),
        infrahub_staging=str(tmp_path / 'staging'), infrahub_result_dir=str(tmp_path),
        infrahub_snapshots=['snapshot'],
    )
    if root:
        variables['ssh_uid'] = {'stdout': '0'}
    elif os.getuid() == 0:
        # Exercise the copy branch on root-only CI runners without changing users.
        variables['needs_copy'] = True
    return subprocess.run(
        ['ansible-playbook', '-i', 'localhost,', '-vvv', str(PLAYBOOK), '-e', json.dumps(variables)],
        cwd=tmp_path, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        env={
            'PATH': os.environ['PATH'], 'HOME': str(tmp_path), 'PYTHONDONTWRITEBYTECODE': '1',
            'LANG': 'en_US.UTF-8' if sys.platform == 'darwin' else 'C.UTF-8',
        },
    )


@pytest.fixture
def published(tmp_path):
    source = tmp_path / 'published/snapshot'
    source.mkdir(parents=True, mode=0o700)
    (source / ARCHIVE).write_bytes(b'synthetic-private-payload')
    (source / SIDECAR).write_bytes(b'synthetic-sidecar')
    (tmp_path / 'staging').mkdir()
    return source


@pytest.mark.parametrize('root', [True, False])
def test_fetch_pair_without_slurp(tmp_path, published, root):
    # Root must succeed without any usable temporary space on the source.
    if not root:
        (tmp_path / 'copies').mkdir()
    run = pull(tmp_path, root=root)
    assert run.returncode == 0, run.stdout
    assert 'slurp.py' not in run.stdout
    assert 'synthetic-private-payload' not in run.stdout
    for name in (ARCHIVE, SIDECAR):
        assert (tmp_path / 'staging/snapshot' / name).read_bytes() == (published / name).read_bytes()
    assert json.loads((tmp_path / 'localhost.json').read_text()) == {'host': 'localhost'}
    assert not list((tmp_path / 'copies').glob('*'))


def test_missing_source_fails_without_slurp(tmp_path, published):
    (published / SIDECAR).unlink()
    run = pull(tmp_path, root=True)
    assert run.returncode == 2, run.stdout
    assert (tmp_path / 'staging/snapshot' / ARCHIVE).exists()
    assert 'slurp.py' not in run.stdout
    assert not (tmp_path / 'localhost.json').exists()


@pytest.mark.parametrize('failure', ['copy', 'fetch'])
def test_private_copy_cleaned_on_failure(tmp_path, published, failure):
    (tmp_path / 'copies').mkdir()
    if failure == 'copy':
        (published / SIDECAR).unlink()
    else:
        (tmp_path / 'staging/snapshot').touch()
    run = pull(tmp_path, root=False)
    assert run.returncode == 2, run.stdout
    assert not (tmp_path / 'localhost.json').exists()
    assert not list((tmp_path / 'copies').iterdir())
    assert 'synthetic-private-payload' not in run.stdout
