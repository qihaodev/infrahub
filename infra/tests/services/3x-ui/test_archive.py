import io
import json
import sqlite3
import sys
import tarfile
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'ansible/services/3x-ui/scripts'))
import archive


class TargetTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.project = Path(tmp.name) / 'panel'
        self.project.mkdir()

    def test_replace_requires_ownership_not_a_healthy_database(self):
        (self.project / 'db').mkdir()
        (self.project / archive.DATABASE).write_bytes(b'corrupt')
        with self.assertRaisesRegex(ValueError, 'unmanaged project'):
            archive.check_destination(self.project, replace=True)
        archive.check_destination(self.project, replace=True, managed=True)
        (self.project / '.env').write_text('INFRAHUB_SERVICE=other\n')
        with self.assertRaisesRegex(ValueError, 'conflicting service'):
            archive.check_destination(self.project, replace=True, managed=True)

    @patch('archive.subprocess.check_output', return_value='')
    def test_only_clean_restore_can_keep_an_unknown_directory_with_extras(self, docker):
        (self.project / 'notes').touch()
        archive.check_target(self.project, 'clean', False)
        for policy in ('deploy', 'replace'):
            with self.subTest(policy=policy), self.assertRaisesRegex(ValueError, 'unmanaged project'):
                archive.check_target(self.project, policy, False)

    @patch('archive.subprocess.check_output')
    def test_verify_stopped_panels_but_only_stop_owned_running_panels(self, docker):
        labels = {
            'com.docker.compose.project': 'infrahub-panel',
            'com.docker.compose.service': 'x-ui',
            'com.docker.compose.project.working_dir': str(self.project),
            'com.docker.compose.project.config_files': str(self.project / 'compose.yml'),
        }
        panel = {
            'Id': 'panel-id', 'Name': '/infrahub-panel', 'State': {'Running': False},
            'Config': {'Labels': labels, 'Image': 'ghcr.io/mhsanaei/3x-ui:v3'},
            'Mounts': [{'Type': 'bind', 'Source': str(self.project / source), 'Destination': dest}
                       for source, dest in [('db', '/etc/x-ui'), ('cert', '/root/cert'), ('acme', '/root/.acme.sh')]],
        }

        def inspect(args, **kwargs):
            if 'ps' in args:
                return 'panel-id\n' if '--all' in args else ''
            return json.dumps([panel])

        docker.side_effect = inspect
        (self.project / 'notes').touch()
        self.assertEqual(archive.check_target(self.project, 'replace', False), [])
        labels['com.docker.compose.project.working_dir'] = '/other'
        with self.assertRaisesRegex(ValueError, 'unmanaged container'):
            archive.check_target(self.project, 'replace', True)
        labels['com.docker.compose.project.working_dir'] = str(self.project)
        panel['State']['Running'] = True
        self.assertEqual(archive.check_target(self.project, 'replace', True), ['panel-id'])
        panel['Mounts'][0]['Source'] = '/other/db'
        with self.assertRaisesRegex(ValueError, 'unmanaged container'):
            archive.check_target(self.project, 'replace', True)


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        source = self.root / '3x-ui'
        for name in archive.DATA:
            (source / name).mkdir(parents=True)
        (source / 'cert/key.pem').write_text('fixture')
        db = sqlite3.connect(source / archive.DATABASE)
        self.addCleanup(db.close)
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('CREATE TABLE users (name TEXT)')
        db.execute("INSERT INTO users VALUES ('test')")
        db.commit()
        with redirect_stdout(io.StringIO()) as output:
            archive.backup(source, self.root / 'store', 'test-vm', 'test-image')
        self.path, = self.root.glob('store/*/backup.tar.gz')
        self.assertEqual(json.loads(output.getvalue()), {'id': self.path.parent.name, 'path': str(self.path)})
        self.sidecar = self.path.with_suffix('.gz.sha256')
        self.dest = self.root / 'dest'

    def restore(self):
        archive.restore(self.path, self.sidecar, self.dest, 'test-image')

    def test_round_trip(self):
        self.restore()
        db = archive.open_database(self.dest / archive.DATABASE)
        self.addCleanup(db.close)
        self.assertEqual(db.execute('SELECT name FROM users').fetchall(), [('test',)])
        self.assertEqual((self.dest / 'cert/key.pem').read_text(), 'fixture')
        with self.assertRaisesRegex(ValueError, 'non-empty'):
            self.restore()

    def test_restore_custom_service_snapshot(self):
        source = (self.root / '3x-ui').rename(self.root / 'personal')
        archive.backup(source, self.root / 'custom', 'test-vm', 'test-image')
        path, = self.root.glob('custom/*/backup.tar.gz')
        archive.restore(path, path.with_suffix('.gz.sha256'), self.dest, 'test-image')
        self.assertTrue((self.dest / archive.DATABASE).is_file())

    def test_restore_requires_matching_implementation_regardless_of_service_name(self):
        staging = self.root / 'unpacked'
        archive.unpack(self.path, staging)
        manifest = staging / 'manifest.json'
        info = json.loads(manifest.read_text())
        info.pop('implementation')
        for service in ('xray', '3x-ui'):
            for fields in ({}, {'implementation': 'pasarguard-panel'}):
                with self.subTest(service=service, fields=fields):
                    manifest.write_text(json.dumps(dict(info, service=service, **fields)))
                    with tarfile.open(self.path, 'w:gz') as tar:
                        for entry in staging.iterdir():
                            tar.add(entry, arcname=entry.name)
                    self.sidecar.write_text(archive.checksum(self.path))
                    target = self.dest / service / fields.get('implementation', 'missing')
                    with self.assertRaisesRegex(ValueError, 'incompatible'):
                        archive.restore(self.path, self.sidecar, target, 'test-image')
                    self.assertFalse((target / archive.DATABASE).exists())

    def test_partial_install_identifies_installed_data(self):
        replace = Path.replace

        def fail_on_cert(source, target):
            if target == self.dest / 'cert':
                raise OSError('simulated install failure')
            return replace(source, target)

        with patch.object(Path, 'replace', fail_on_cert):
            with self.assertRaisesRegex(RuntimeError, r'/cert\. Installed directories: db\.'):
                self.restore()
        self.assertTrue((self.dest / archive.DATABASE).is_file())
        self.assertFalse((self.dest / 'cert').exists())
        self.assertFalse((self.dest / 'acme').exists())
        archive.verify(self.path, self.sidecar)

    def test_preserve_existing_files_only_for_empty_data(self):
        self.restore()
        previous = self.root / 'previous'
        (previous / 'db').mkdir(parents=True)
        (previous / 'notes').write_text('keep')
        (previous / '.env').write_text('previous')
        (self.dest / '.env').write_text('current')
        archive.preserve_extras(previous, self.dest)
        self.assertEqual((self.dest / 'notes').read_text(), 'keep')
        self.assertEqual((self.dest / '.env').read_text(), 'current')
        (previous / archive.DATABASE).touch()
        with self.assertRaisesRegex(ValueError, 'non-empty'):
            archive.preserve_extras(previous, self.dest)

    def test_corrupt_archive(self):
        self.path.write_bytes(b'broken')
        with self.assertRaisesRegex(ValueError, 'checksum'):
            self.restore()
        self.assertFalse(self.dest.exists())

    def test_incompatible_image(self):
        with self.assertRaisesRegex(ValueError, 'incompatible'):
            archive.restore(self.path, self.sidecar, self.dest, 'different')
        self.assertFalse((self.dest / 'db').exists())

    def test_unsafe_member(self):
        with tarfile.open(self.path, 'w:gz') as tar:
            tar.addfile(tarfile.TarInfo('db/../../outside'), io.BytesIO())
        self.sidecar.write_text(archive.checksum(self.path))
        with self.assertRaisesRegex(ValueError, 'invalid archive entry'):
            self.restore()
        self.assertFalse((self.dest / 'db').exists())


if __name__ == '__main__':
    unittest.main()
