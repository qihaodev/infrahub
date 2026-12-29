import importlib.util
import io
import stat
import tarfile
from pathlib import Path

import pytest


script = Path(__file__).resolve().parents[3] / 'ansible/services/__frp/archive.py'
spec = importlib.util.spec_from_file_location('frp_archive', script)
archive = importlib.util.module_from_spec(spec)
spec.loader.exec_module(archive)


@pytest.fixture
def project(tmp_path):
    project = tmp_path / 'edge'
    data = project / 'data'
    data.mkdir(parents=True)
    (data / 'identity.json').write_bytes(b'{"fixture": true}\n')
    (data / 'runtime.key').write_text('regenerated')
    return project


@pytest.fixture
def snapshot(tmp_path, project):
    result = archive.backup(project, tmp_path / 'store', 'frpc', 'source', 'client:v1')
    return Path(result['path']).parent


@pytest.mark.parametrize('component', ['frps', 'frpc'])
def test_identity_only_round_trip(tmp_path, project, component):
    store = tmp_path / 'store'
    result = archive.backup(project, store, component, 'source', 'image:v1')
    path = store / result['id'] / 'backup.tar.gz'
    assert result['path'] == str(path)
    with tarfile.open(path) as tar:
        assert sorted(tar.getnames()) == ['data/identity.json', 'manifest.json']
    # A custom backup-pull output name survives upload under the canonical filename.
    path.with_suffix('.gz.sha256').write_text(f'{archive.checksum(path)}  custom.tar.gz\n')
    staging = tmp_path / 'new-service'
    origin = archive.unpack(path.parent, staging, component, 'image:v1')
    assert origin == {'service': 'edge', 'source': 'source', 'id': result['id']}
    restored = staging / 'data/identity.json'
    assert list(staging.rglob('*')) == [staging / 'data', restored]
    assert restored.read_bytes() == (project / 'data/identity.json').read_bytes()
    assert stat.S_IMODE(restored.stat().st_mode) == 0o600


def test_linked_identity_never_published(tmp_path, project):
    identity = project / 'data/identity.json'
    identity.rename(project / 'outside')
    identity.symlink_to(project / 'outside')
    with pytest.raises(ValueError, match='unsafe'):
        archive.backup(project, tmp_path / 'store', 'frpc', 'source', 'client:v1')
    assert not list(tmp_path.glob('store/*/backup.tar.gz'))


def test_corrupt_snapshot(tmp_path, snapshot):
    (snapshot / 'backup.tar.gz').write_bytes(b'broken')
    with pytest.raises(ValueError, match='checksum'):
        archive.unpack(snapshot, tmp_path / 'stage', 'frpc', 'client:v1')
    assert not (tmp_path / 'stage').exists()


@pytest.mark.parametrize('component,image', [('frps', 'client:v1'), ('frpc', 'client:v2')])
def test_incompatible_snapshot(tmp_path, snapshot, component, image):
    with pytest.raises(ValueError, match='Incompatible'):
        archive.unpack(snapshot, tmp_path / 'stage', component, image)
    assert not (tmp_path / 'stage').exists()


@pytest.mark.parametrize('member', ['../outside', 'link', 'duplicate', 'missing'])
def test_reject_unsafe_or_incomplete_snapshot(tmp_path, snapshot, member):
    path = snapshot / 'backup.tar.gz'
    with tarfile.open(path, 'w:gz') as tar:
        if member != 'missing':
            entry = tarfile.TarInfo('../outside' if member == '../outside' else 'data/identity.json')
            entry.size = 2
            if member == 'link':
                entry.type = tarfile.SYMTYPE
                entry.linkname = '../../outside'
            tar.addfile(entry, io.BytesIO(b'{}'))
            if member == 'duplicate':
                tar.addfile(entry, io.BytesIO(b'{}'))
    path.with_suffix('.gz.sha256').write_text(archive.checksum(path))
    with pytest.raises(ValueError, match='Incomplete' if member == 'missing' else 'unsafe'):
        archive.unpack(snapshot, tmp_path / 'stage', 'frpc', 'client:v1')
    assert not (tmp_path / 'stage').exists()
    assert not (tmp_path / 'outside').exists()
