import importlib.util
import tarfile
from pathlib import Path

import pytest


script = Path(__file__).resolve().parents[3] / 'ansible/services/cliproxyapi/archive.py'
spec = importlib.util.spec_from_file_location('cliproxyapi_archive', script)
archive = importlib.util.module_from_spec(spec)
spec.loader.exec_module(archive)

STATE = {
    'data/config.yaml': b'port: 8317',
    'data/auths/kv.db': b'consistent database',
    'data/auths/nested/account.json': b'{}',
    'credentials/management-key': b'test-only',
}


@pytest.fixture
def project(tmp_path):
    root = tmp_path / 'proxy'
    for name, content in STATE.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    for name in ('.env', 'compose.yml', 'data/log', 'credentials/other'):
        (root / name).touch()
    return root


@pytest.fixture
def docker(monkeypatch, project):
    commands = []

    def run(argv, **kwargs):
        commands.append(argv)
        if argv[1] == 'start':
            (project / 'data/auths/kv.db').write_bytes(b'changed after restart')

    monkeypatch.setattr(archive.subprocess, 'run', run)
    return commands


def test_backup_round_trip_only_copies_persistent_state(tmp_path, project, docker):
    result = archive.backup(project, tmp_path / 'store', 'infrahub-proxy', 'host', 'image')
    assert docker == [['docker', 'stop', 'infrahub-proxy'], ['docker', 'start', 'infrahub-proxy']]
    source = Path(result['path']).parent
    restored = tmp_path / 'restored'
    origin = archive.unpack(source, restored, 'image')
    assert origin == {'service': 'proxy', 'source': 'host', 'id': result['id']}
    files = {str(p.relative_to(restored)): p.read_bytes() for p in restored.rglob('*') if p.is_file()}
    assert files == STATE
    for path in restored.rglob('*'):
        assert path.stat().st_mode & 0o077 == 0


def test_copy_error_restarts_service_without_publishing(tmp_path, project, docker):
    (project / 'data/auths/link').symlink_to(project / '.env')
    store = tmp_path / 'store'
    with pytest.raises(ValueError, match='Unsafe'):
        archive.backup(project, store, 'infrahub-proxy', 'host', 'image')
    assert docker[-1] == ['docker', 'start', 'infrahub-proxy']
    assert not list(store.iterdir())


def test_reject_wrong_image_and_corrupt_snapshot(tmp_path, project, docker):
    result = archive.backup(project, tmp_path / 'store', 'infrahub-proxy', 'host', 'image')
    path = Path(result['path'])
    with pytest.raises(ValueError, match='Incompatible'):
        archive.unpack(path.parent, tmp_path / 'restore', 'other')
    path.write_bytes(b'corrupted')
    with pytest.raises(ValueError, match='checksum'):
        archive.unpack(path.parent, tmp_path / 'restore', 'image')


@pytest.mark.parametrize('name,kind', [
    ('data/auths/../../outside', tarfile.REGTYPE),
    ('data/auths/link', tarfile.SYMTYPE),
    ('data/auths/link', tarfile.LNKTYPE),
    ('data/auths/pipe', tarfile.FIFOTYPE),
    ('credentials/other', tarfile.REGTYPE),
    ('data/config.yaml', tarfile.DIRTYPE),
    ('data/auths', tarfile.DIRTYPE),
])
def test_reject_unsafe_or_duplicate_entries(tmp_path, project, name, kind):
    path = tmp_path / 'unsafe.tar'
    with tarfile.open(path, 'w') as tar:
        for item in ('data', 'data/auths', 'data/config.yaml', 'credentials', 'credentials/management-key'):
            tar.add(project / item, arcname=item, recursive=item == 'data/auths')
        entry = tarfile.TarInfo(name)
        entry.type = kind
        tar.addfile(entry)
    with tarfile.open(path) as tar, pytest.raises(ValueError):
        list(archive.storage_entries(tar))


@pytest.mark.parametrize('missing', ['data/auths/kv.db', 'credentials/management-key', 'data/config.yaml'])
def test_reject_incomplete_state(tmp_path, project, docker, missing):
    (project / missing).unlink()
    store = tmp_path / 'store'
    with pytest.raises((FileNotFoundError, ValueError)):
        archive.backup(project, store, 'infrahub-proxy', 'host', 'image')
    assert not list(store.iterdir())
