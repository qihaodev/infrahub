import ctypes
import importlib.util
import os
import shutil
import sys
from pathlib import Path

import pytest


script = Path(__file__).resolve().parents[3] / 'ansible/backup/cutover.py'
spec = importlib.util.spec_from_file_location('cutover', script)
cutover = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cutover)


@pytest.fixture(autouse=True)
def native_rename(monkeypatch):
    # Linux CI exercises the exact remote syscall; macOS controllers have equivalent native flags.
    if sys.platform == 'darwin':
        def rename(source, target, flags):
            operation = {cutover.RENAME_NOREPLACE: 4, cutover.RENAME_EXCHANGE: 2}[flags]
            if ctypes.CDLL(None, use_errno=True).renamex_np(os.fsencode(source), os.fsencode(target), operation):
                error = ctypes.get_errno()
                raise OSError(error, os.strerror(error))
        monkeypatch.setattr(cutover, 'rename', rename)


def stage(tmp_path, value):
    candidate = tmp_path / '.restore' / 'instance'
    candidate.mkdir(parents=True)
    (candidate / 'identity').write_text(value)
    return candidate


def test_new_project_never_overwrites_a_late_arrival(tmp_path):
    project = tmp_path / 'app'
    cutover.publish(project, stage(tmp_path, 'first'))
    with pytest.raises(FileExistsError):
        cutover.publish(project, stage(tmp_path, 'second'))
    assert (project / 'identity').read_text() == 'first'


@pytest.mark.parametrize('interrupt', ['before', 'after', None])
def test_cleanup_never_removes_the_previous_project(tmp_path, monkeypatch, interrupt):
    project = tmp_path / 'app'
    cutover.publish(project, stage(tmp_path, 'previous'))
    inode = project.stat().st_ino
    retained = cutover.reserve(project)
    assert retained.parent.stat().st_mode & 0o777 == 0o700
    candidate = stage(tmp_path, 'new')
    native = cutover.rename

    def rename(source, target, flags):
        if flags == cutover.RENAME_EXCHANGE and interrupt == 'before':
            raise InterruptedError
        native(source, target, flags)
        if flags == cutover.RENAME_EXCHANGE and interrupt == 'after':
            raise InterruptedError

    monkeypatch.setattr(cutover, 'rename', rename)
    if interrupt:
        with pytest.raises(InterruptedError):
            cutover.publish(project, candidate, retained, inode)
    else:
        cutover.publish(project, candidate, retained, inode)
    shutil.rmtree(candidate.parent)
    assert (project / 'identity').read_text() == ('previous' if interrupt == 'before' else 'new')
    assert (retained / 'identity').read_text() == ('new' if interrupt == 'before' else 'previous')


def test_refuse_changed_project_before_exchange(tmp_path):
    project = tmp_path / 'app'
    project.mkdir()
    inode = project.stat().st_ino
    retained = cutover.reserve(project)
    project.rename(tmp_path / 'moved')
    project.mkdir()
    with pytest.raises(ValueError, match='destination changed'):
        cutover.publish(project, stage(tmp_path, 'new'), retained, inode)
    assert not retained.exists()
    assert not list(project.iterdir())
