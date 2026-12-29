"""Publish an entire validated restore without a gap at the live project path."""
import ctypes
import os
import sys
import tempfile
from pathlib import Path

AT_FDCWD = -100
RENAME_NOREPLACE = 1
RENAME_EXCHANGE = 2


def rename(source, destination, flags):
    # Linux renameat2 via glibc. Two separate moves would strand a stopped container on interruption.
    renameat2 = ctypes.CDLL(None, use_errno=True).renameat2
    if renameat2(AT_FDCWD, os.fsencode(source), AT_FDCWD, os.fsencode(destination), flags):
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), str(destination))


def reserve(project):
    # A same-filesystem bind mount is invisible to ismount but still blocks a rename.
    mountinfo = Path('/proc/self/mountinfo')
    if project.is_mount() or (mountinfo.exists() and any(
            line.split()[4] == str(project.resolve()) for line in mountinfo.read_text().splitlines())):
        raise ValueError('Cannot exchange a mounted project directory')
    # Check filesystem support before stopping a service, using only empty private directories.
    with tempfile.TemporaryDirectory(dir=project.parent) as tmp:
        left, right = Path(tmp) / 'left', Path(tmp) / 'right'
        left.mkdir()
        rename(left, right, RENAME_NOREPLACE)
        left.mkdir()
        rename(left, right, RENAME_EXCHANGE)
    return Path(tempfile.mkdtemp(dir=project.parent, prefix=f'{project.name}-before-restore-')) / 'project'


def publish(project, candidate, retained=None, inode=None):
    if candidate.is_symlink() or not candidate.is_dir():
        raise ValueError('Missing or unsafe restore candidate')
    if retained is None:
        rename(candidate, project, RENAME_NOREPLACE)
        return
    if project.is_symlink() or not project.is_dir() or project.stat().st_ino != int(inode):
        raise ValueError('Restore destination changed since ownership check')
    # Never exchange with staging: its unconditional cleanup would then delete the old project.
    rename(candidate, retained, RENAME_NOREPLACE)
    rename(retained, project, RENAME_EXCHANGE)


if __name__ == '__main__':
    action, project, *args = sys.argv[1:]
    if action == 'reserve':
        print(reserve(Path(project)))
    elif action == 'publish':
        candidate, *previous = args
        publish(Path(project), Path(candidate), *previous)
    else:
        sys.exit('Unknown restore action')
