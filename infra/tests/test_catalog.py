from pathlib import Path
from runpy import run_path

import pytest


catalog = run_path(str(Path(__file__).parents[1] / 'ansible/backup/catalog.py'))['catalog']
SNAPSHOT = '20260101T000000Z-aaaaaaaaaaaa'
DIGEST = 'a' * 64


def test_unpublished_directories_are_not_snapshots(tmp_path):
    store = tmp_path / 'store'
    assert catalog(store) == []
    (store / 'tmpa1b2c3d4' / 'publish').mkdir(parents=True)
    (store / '.staging').mkdir()
    pending = store / 'tmpunpublished'
    pending.mkdir()
    (pending / 'backup.tar.gz').write_bytes(b'data')
    (pending / 'backup.tar.gz.sha256').write_text(DIGEST)
    assert catalog(store) == []
    with pytest.raises(ValueError, match='No published snapshot'):
        catalog(store, 'tmpa1b2c3d4')


@pytest.mark.parametrize('missing', ['backup.tar.gz', 'backup.tar.gz.sha256'])
def test_incomplete_snapshot_fails_batch_but_not_an_explicit_good_selection(tmp_path, missing):
    broken = '20260201T000000Z-bbbbbbbbbbbb'
    for name in (SNAPSHOT, broken):
        directory = tmp_path / name
        directory.mkdir()
        (directory / 'backup.tar.gz').write_bytes(b'data')
        (directory / 'backup.tar.gz.sha256').write_text(f'{DIGEST}  backup.tar.gz\n')
    assert [entry['id'] for entry in catalog(tmp_path)] == [SNAPSHOT, broken]

    (tmp_path / broken / missing).unlink()
    with pytest.raises(ValueError, match=broken):
        catalog(tmp_path)
    with pytest.raises(ValueError, match=broken):
        catalog(tmp_path, broken)
    assert catalog(tmp_path, SNAPSHOT) == [dict(id=SNAPSHOT, size=4, digest=DIGEST)]


def test_empty_checksum_is_invalid(tmp_path):
    directory = tmp_path / SNAPSHOT
    directory.mkdir()
    (directory / 'backup.tar.gz').write_bytes(b'data')
    (directory / 'backup.tar.gz.sha256').write_text('')
    with pytest.raises(ValueError, match='Invalid checksum'):
        catalog(tmp_path)
