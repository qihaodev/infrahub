import importlib.util
import json
import sqlite3
import tarfile
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock

import pytest


def load(directory, name):
    source = Path(__file__).parents[3] / 'ansible/services' / directory / (name + '.py')
    spec = importlib.util.spec_from_file_location(name, source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


archive = load('__pasarguard', 'archive')
node = load('pasarguard-node', 'node')
panel = load('pasarguard-panel', 'panel')


@pytest.fixture
def node_project(tmp_path):
    project = tmp_path / 'edge'
    node.create_project(project, 'edge@one', 'admin@one', '192.0.2.1')
    return project


def register(project, address='192.0.2.1'):
    return node.registration(project / 'data', 'admin@one', address, 62050, 1)


def test_interrupted_panel_creation_retries_without_replacing_setup(tmp_path, monkeypatch):
    project = tmp_path / 'admin'
    with monkeypatch.context() as patch:
        patch.setattr(panel.secrets, 'token_hex', Mock(side_effect=InterruptedError))
        with pytest.raises(InterruptedError):
            panel.create_project(project)
    assert not project.exists()
    panel.create_project(project)
    assert project.stat().st_mode & 0o777 == 0o700
    assert (project / 'data/runtime').is_dir()
    archive.check(project, archive.PANEL)
    marker = project / 'data/initializing'
    original = marker.read_text()
    assert original
    with pytest.raises(FileExistsError):
        panel.create_project(project)
    assert marker.read_text() == original


def test_interrupted_node_creation_retries_without_replacing_identity(tmp_path, monkeypatch):
    project = tmp_path / 'edge'
    args = (project, 'edge@one', 'admin@one', '192.0.2.1')
    with monkeypatch.context() as patch:
        patch.setattr(node, 'issue', Mock(side_effect=InterruptedError))
        with pytest.raises(InterruptedError):
            node.create_project(*args)
    assert not project.exists()
    node.create_project(*args)
    assert project.stat().st_mode & 0o777 == 0o700
    archive.check(project, archive.NODE)
    original = register(project)
    with pytest.raises(FileExistsError):
        node.create_project(*args)
    assert register(project) == original


@pytest.mark.parametrize('implementation', [archive.PANEL, archive.NODE])
def test_replace_checks_project_not_broken_identity(tmp_path, implementation):
    project = tmp_path / 'app'
    (project / 'data').mkdir(parents=True)
    services = Path(archive.__file__).parents[1]
    compose = project / 'compose.yml'
    compose.write_bytes((services / implementation / 'compose.yml').read_bytes())
    expected = archive.digest(compose)
    env = project / '.env'
    ownership = 'COMPOSE_PROJECT_NAME=infrahub-app\nINFRAHUB_SERVICE=app\n'
    env.write_text(ownership)
    with pytest.raises(ValueError, match='identity'):
        archive.check(project, implementation)
    archive.check_destination(project, expected)
    foreign = archive.NODE if implementation == archive.PANEL else archive.PANEL
    compose.write_bytes((services / foreign / 'compose.yml').read_bytes())
    with pytest.raises(ValueError, match='implementation'):
        archive.check_destination(project, expected)
    compose.write_bytes((services / implementation / 'compose.yml').read_bytes())
    env.write_text('COMPOSE_PROJECT_NAME=infrahub-other\nINFRAHUB_SERVICE=app\n')
    with pytest.raises(ValueError, match='ownership'):
        archive.check_destination(project, expected)
    env.write_text(ownership)
    compose.unlink()
    compose.symlink_to(services / implementation / 'compose.yml')
    with pytest.raises(ValueError, match='unsafe'):
        archive.check_destination(project, expected)


def test_node_retry_and_rotation(node_project):
    initial = register(node_project)
    archive.check(node_project, archive.NODE)
    assert register(node_project) == initial
    client = panel.Panel('admin', 8000)
    record = dict(initial['node'], status='connected', id=42)
    client.request = Mock(return_value=record)
    assert client.ensure_node([], initial) == 42
    assert client.node_changed
    client.node_changed = False
    assert client.ensure_node([record], initial) == 42
    assert not client.node_changed
    assert len([call for call in client.request.call_args_list if call.args[0] == 'node']) == 1
    (node_project / 'data/binding').write_text('42')
    (node_project / 'data/pending').unlink()
    with pytest.raises(ValueError, match='Panel reference changed'):
        node.registration(node_project / 'data', 'other@two', '192.0.2.2', 62050, 1)
    assert not (node_project / 'data/previous.pem').exists()
    rotated = register(node_project, '192.0.2.2')
    assert rotated['previous_ca'] == initial['node']['server_ca']
    assert rotated['node']['api_key'] == initial['node']['api_key']
    assert rotated['node']['server_ca'] != initial['node']['server_ca']
    with pytest.raises(ValueError):
        client.ensure_node([], rotated)
    for override in [dict(id=13), dict(status='disabled'), dict(api_key='different'), dict(server_ca='foreign')]:
        with pytest.raises(ValueError):
            client.ensure_node([dict(record, **override)], rotated)
    client.request = Mock(return_value=dict(rotated['node'], status='connected', id=42))
    assert client.ensure_node([record], rotated) == 42
    assert client.request.call_args_list[0].args == ('node/42', {
        'address': '192.0.2.2', 'server_ca': rotated['node']['server_ca']}, 'PUT')


def test_verify_migration_reports_connection_without_modifying_panel(node_project):
    payload = dict(register(node_project), binding=42)
    record = dict(payload['node'], status='connected', id=42)
    client = panel.Panel('admin', 8000)
    client.request = Mock(side_effect=AssertionError('Restore preflight must be read-only'))
    assert client.ensure_node([record], payload, verify_only=True) == 'connected-here'
    payload['node']['address'] = '192.0.2.2'
    assert client.ensure_node([record], payload, verify_only=True) == 'connected-elsewhere'
    record['status'] = 'disconnected'
    assert client.ensure_node([record], payload, verify_only=True) == 'offline'
    with pytest.raises(ValueError, match='Conflicting'):
        client.ensure_node([dict(record, id=43)], payload, verify_only=True)


def test_node_snapshot(tmp_path, node_project, capsys):
    prior = register(node_project)
    store = tmp_path / 'store'
    with pytest.raises(ValueError):
        archive.backup(node_project, store, archive.NODE, 'one', 'node:1')
    (node_project / 'data/binding').write_text('42')
    (node_project / 'data/pending').unlink()
    archive.backup(node_project, store, archive.NODE, 'one', 'node:1')
    snapshot, = store.iterdir()
    assert json.loads(capsys.readouterr().out) == {
        'id': snapshot.name, 'path': str(snapshot / archive.ARCHIVE),
    }
    target = tmp_path / 'restored'
    archive.unpack(snapshot, target, archive.NODE, 'node:1')
    assert register(target)['node'] == prior['node']
    (target / 'data/binding').unlink()
    with pytest.raises(ValueError):
        archive.check(target, archive.NODE)
    with pytest.raises(ValueError, match='Incompatible'):
        archive.unpack(snapshot, tmp_path / 'wrong', archive.NODE, 'node:2')
    (snapshot / archive.ARCHIVE).write_bytes(b'broken')
    with pytest.raises(ValueError, match='checksum'):
        archive.unpack(snapshot, tmp_path / 'broken', archive.NODE, 'node:1')


def test_panel_ready_rejects_revoked_key_without_writing_credentials(tmp_path, monkeypatch, capsys):
    client = panel.Panel('admin', 8000)
    client.root = tmp_path
    key = tmp_path / 'data/machine.key'
    key.parent.mkdir()
    key.write_text('revoked-key')
    client.verify_endpoint = Mock()
    client.http.open = Mock(side_effect=panel.HTTPError('nodes', 401, 'Unauthorized', {}, None))
    monkeypatch.setattr(panel, 'Panel', lambda service, port: client)

    with pytest.raises(panel.HTTPError):
        panel.main('ready', 'admin', '8000')

    assert key.read_text() == 'revoked-key'
    assert not (tmp_path / 'owner.json').exists()
    assert capsys.readouterr() == ('', '')


def test_panel_online_snapshot(tmp_path):
    runtime = tmp_path / 'data/runtime'
    runtime.mkdir(parents=True)
    (tmp_path / 'data/machine.key').write_text('test-key')
    (tmp_path / 'owner.json').write_text('not part of the backup')
    store = tmp_path / 'store'
    with closing(sqlite3.connect(runtime / 'db.sqlite3')) as db:
        db.execute('PRAGMA journal_mode=WAL')
        for table in ('users', 'admins', 'nodes', 'api_keys'):
            db.execute(f'CREATE TABLE {table}(name TEXT)')
        db.execute("INSERT INTO users VALUES ('alice')")
        db.commit()
        archive.backup(tmp_path, store, archive.PANEL, 'one', 'panel:1')
    snapshot, = store.iterdir()
    target = tmp_path / 'recovered'
    archive.unpack(snapshot, target, archive.PANEL, 'panel:1')
    assert not (target / 'owner.json').exists()
    assert json.loads((target / 'manifest.json').read_text())['source'] == 'one'
    with archive.database(target / 'data' / archive.DB) as db:
        assert db.execute('SELECT * FROM users').fetchall() == [('alice',)]
    client = panel.Panel('admin', 8000)
    client.root = target
    client.initialize('other')
    assert not (target / 'owner.json').exists()
    (target / 'data/machine.key').unlink()
    with pytest.raises(ValueError, match='identity'):
        client.initialize('other')


def test_interrupted_key_delivery_never_replaces_an_existing_key(tmp_path):
    client = panel.Panel('admin', 8000)
    client.root = tmp_path
    data = tmp_path / 'data'
    data.mkdir()
    (data / 'initializing').write_text('pending')
    role = dict(id=2, name='administrator', is_owner=False,
                permissions={'nodes': dict(read=True, create=True, update=True, reconnect=True)})
    admin = dict(id=2, username='infrahub', role=role, note='pending')
    client.request = Mock(side_effect=[{'access_token': 'token'}, {'roles': [role]}, {'admins': [admin]},
                                       panel.HTTPError('api_key', 409, 'conflict', {}, None)])
    with pytest.raises(panel.KeyConflict):
        client.initialize('qihao')
    assert not (data / 'machine.key').exists()
    assert (data / 'initializing').is_file()
    panel.publish_secret(data / 'machine.key', 'original')
    with pytest.raises(FileExistsError):
        panel.publish_secret(data / 'machine.key', 'replacement')
    assert (data / 'machine.key').read_text() == 'original'
    assert (data / 'machine.key').stat().st_mode & 0o777 == 0o600


def test_panel_rejects_unrelated_automation_admin(tmp_path):
    client = panel.Panel('admin', 8000)
    client.root = tmp_path
    (tmp_path / 'data').mkdir()
    (tmp_path / 'data/initializing').write_text('pending')
    role = dict(id=2, name='administrator', is_owner=False,
                permissions={'nodes': dict(read=True, create=True, update=True, reconnect=True)})
    client.request = Mock(side_effect=[{'access_token': 'token'}, {'roles': [role]},
                                      {'admins': [dict(username='infrahub', role=role)]}])
    with pytest.raises(ValueError, match='automation account'):
        client.initialize('qihao')
    assert not (tmp_path / 'data/machine.key').exists()


@pytest.mark.parametrize('name,kind', [('../escape', tarfile.REGTYPE), ('manifest.json', tarfile.SYMTYPE)])
def test_hostile_archive(tmp_path, name, kind):
    path = tmp_path / archive.ARCHIVE
    with tarfile.open(path, 'w:gz') as tar:
        entry = tarfile.TarInfo(name)
        entry.type = kind
        tar.addfile(entry)
    (tmp_path / (archive.ARCHIVE + '.sha256')).write_text(archive.digest(path))
    with pytest.raises(ValueError, match='unsafe'):
        archive.unpack(tmp_path, tmp_path / 'target', archive.PANEL, 'panel:1')
    assert not (tmp_path / 'escape').exists()
