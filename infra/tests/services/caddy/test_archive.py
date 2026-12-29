import importlib.util
import io
import json
import tarfile
from pathlib import Path

import pytest


script = Path(__file__).resolve().parents[3] / 'ansible/services/caddy/archive.py'
spec = importlib.util.spec_from_file_location('caddy_archive', script)
archive = importlib.util.module_from_spec(spec)
spec.loader.exec_module(archive)
COMPOSE_DIGEST = archive.checksum(script.with_name('compose.yml'))

MANIFEST = dict(format=1, implementation='caddy', image='caddy:v1',
                service='edge', source='host', id='snapshot')


@pytest.fixture
def project(tmp_path):
    root = tmp_path / 'edge'
    (root / 'conf').mkdir(parents=True)
    (root / 'conf/Caddyfile').write_text(':80 {}')
    (root / 'data').mkdir()
    (root / '.env').write_text('COMPOSE_PROJECT_NAME=infrahub-edge\n')
    (root / 'compose.yml').write_bytes(script.with_name('compose.yml').read_bytes())
    return root


@pytest.mark.parametrize('missing', ['data', 'conf/Caddyfile', 'both'])
def test_only_restore_accepts_lost_state(project, missing):
    if missing in ('data', 'both'):
        (project / 'data').rmdir()
    if missing in ('conf/Caddyfile', 'both'):
        (project / 'conf/Caddyfile').unlink()
    if missing == 'both':
        (project / 'conf').rmdir()
    archive.check_project(project, 'infrahub-edge', COMPOSE_DIGEST)
    with pytest.raises(ValueError, match='Missing'):
        archive.check_project(project, 'infrahub-edge')


@pytest.mark.parametrize('name', ['data', 'conf', 'conf/Caddyfile', '.env', 'compose.yml'])
def test_restore_rejects_links_even_when_the_target_is_missing(project, name):
    path = project / name
    path.rename(project / 'original')
    path.symlink_to(project / 'missing')
    with pytest.raises(ValueError, match='unsafe|Unsafe'):
        archive.check_project(project, 'infrahub-edge', COMPOSE_DIGEST)


@pytest.mark.parametrize('name,content', [
    ('compose.yml', 'services:\n  caddy:\n    image: other\n'),
    ('.env', 'COMPOSE_PROJECT_NAME=infrahub-other\n'),
    ('compose.yml', 'services:\n  other:\n    image: other\n'),
])
def test_lost_state_does_not_waive_project_identity(project, name, content):
    (project / 'data').rmdir()
    (project / name).write_text(content)
    with pytest.raises(ValueError, match='Unexpected Compose'):
        archive.check_project(project, 'infrahub-edge', COMPOSE_DIGEST)


def snapshot(*entries, manifest=MANIFEST):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode='w:gz') as tar:
        data = json.dumps(manifest).encode()
        header = tarfile.TarInfo('manifest.json')
        header.size = len(data)
        tar.addfile(header, io.BytesIO(data))
        for name, kind in entries:
            entry = tarfile.TarInfo(name)
            entry.type = kind
            tar.addfile(entry)
    stream.seek(0)
    return tarfile.open(fileobj=stream, mode='r:gz')


DATA = ('data', tarfile.DIRTYPE)


def test_accept_empty_storage():
    with snapshot(DATA) as tar:
        origin = archive.read_manifest(tar, 'caddy:v1')
        assert origin == {'service': 'edge', 'source': 'host', 'id': 'snapshot'}
        assert [entry.name for entry in archive.storage_entries(tar)] == ['data']


def test_nested_file_round_trip():
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode='w:gz') as tar:
        for name in ('data', 'data/caddy'):
            entry = tarfile.TarInfo(name)
            entry.type = tarfile.DIRTYPE
            tar.addfile(entry)
        archive.add_data(tar, Path(__file__), 'data/caddy/key')
    stream.seek(0)
    with tarfile.open(fileobj=stream, mode='r:gz') as tar:
        entries = {entry.name: entry for entry in archive.storage_entries(tar)}
        with tar.extractfile(entries['data/caddy/key']) as restored:
            assert restored.read() == Path(__file__).read_bytes()


@pytest.mark.parametrize('change', [{'implementation': 'frps'}, {'format': 2}, {'image': 'caddy:v2'}])
def test_reject_incompatible_manifest(change):
    with snapshot(DATA, manifest={**MANIFEST, **change}) as tar, pytest.raises(ValueError, match='Incompatible'):
        archive.read_manifest(tar, 'caddy:v1')


@pytest.mark.parametrize('entries', [
    [], [('data', tarfile.REGTYPE)], [DATA, DATA],
    [DATA, ('conf/Caddyfile', tarfile.REGTYPE)],
    [DATA, ('data/../outside', tarfile.REGTYPE)],
    [DATA, ('data/link', tarfile.SYMTYPE)],
    [DATA, ('data/link', tarfile.LNKTYPE)],
    [DATA, ('data/pipe', tarfile.FIFOTYPE)],
])
def test_reject_missing_or_unsafe_storage(entries):
    with snapshot(*entries) as tar:
        archive.read_manifest(tar, 'caddy:v1')
        with pytest.raises(ValueError):
            list(archive.storage_entries(tar))


def test_capture_restarts_caddy_on_storage_error(monkeypatch):
    commands = []

    def fail_read(tar, path, name):
        assert path == Path('edge/data')
        assert commands == [['docker', 'stop', 'infrahub-edge']]
        raise OSError('storage unavailable')

    monkeypatch.setattr(archive.subprocess, 'run', lambda argv, **kwargs: commands.append(argv))
    monkeypatch.setattr(archive, 'add_data', fail_read)
    with pytest.raises(OSError, match='storage unavailable'):
        archive.capture(io.BytesIO(), Path('edge'), 'infrahub-edge', MANIFEST)
    assert commands[-1] == ['docker', 'start', 'infrahub-edge']
