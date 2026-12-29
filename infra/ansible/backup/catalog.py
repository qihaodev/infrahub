"""List published backup pairs without reading archive payloads."""
import json
import re
import sys
from pathlib import Path

# TemporaryDirectory also creates alias-safe names under the store before publication.
SNAPSHOT_ID = re.compile(r'[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}')


def catalog(root, snapshot=None):
    if snapshot is None and not root.exists():
        return []
    names = [snapshot] if snapshot is not None else sorted(path.name for path in root.iterdir())
    entries = []
    for name in names:
        if snapshot is None and not SNAPSHOT_ID.fullmatch(name):
            continue
        directory = root / name
        archive = directory / 'backup.tar.gz'
        sidecar = directory / 'backup.tar.gz.sha256'
        if (not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', name)
                or directory.is_symlink() or not directory.is_dir()
                or archive.is_symlink() or sidecar.is_symlink()
                or not archive.is_file() or not sidecar.is_file()):
            if snapshot is not None:
                raise ValueError(f'No published snapshot: {snapshot}')
            raise ValueError(f'Incomplete or unsafe snapshot: {name}')
        fields = sidecar.read_text().split(maxsplit=1)
        if not fields or not re.fullmatch('[0-9a-f]{64}', fields[0]):
            raise ValueError(f'Invalid checksum: {sidecar}')
        entries.append(dict(id=name, size=archive.stat().st_size, digest=fields[0]))
    return entries


if __name__ == '__main__':
    print(json.dumps(catalog(Path(sys.argv[1]), *sys.argv[2:])))
