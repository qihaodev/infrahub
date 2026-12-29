import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest


@pytest.fixture(params=['hub', 'agent'])
def publisher(request, tmp_path):
    service = request.param
    source = Path(__file__).parents[3] / f'ansible/services/beszel-{service}/{service}.py'
    spec = importlib.util.spec_from_file_location(service, source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    data = tmp_path / 'data'
    data.mkdir()
    if service == 'hub':
        return module, data / 'identity.json', ()
    auth = data / 'auth'
    auth.mkdir()
    return module, auth / 'token', (tmp_path,)


def test_publish_preserves_first_writer(publisher):
    module, path, args = publisher
    module.publish(*args, path, 'first')
    original = path.stat()
    with pytest.raises(FileExistsError):
        module.publish(*args, path, 'replacement')
    assert path.stat().st_ino == original.st_ino
    assert path.stat().st_mode & 0o777 == 0o600
    assert path.stat().st_nlink == 1
    assert path.read_text() == (json.dumps('first') if not args else 'first')


@pytest.mark.parametrize('phase', ['before', 'after'])
def test_process_exit_at_publication(publisher, tmp_path, phase):
    module, path, args = publisher
    script = '''
import os, runpy, sys
from pathlib import Path

source, target, phase, *project = sys.argv[1:]
publish = runpy.run_path(source)['publish']
fsync, link = os.fsync, os.link

def interrupt_before(fd):
    fsync(fd)
    os._exit(73)

def interrupt_after(*args, **kwargs):
    link(*args, **kwargs)
    os._exit(73)

if phase == 'before':
    os.fsync = interrupt_before
else:
    os.link = interrupt_after
publish(*map(Path, project), Path(target), 'first')
os._exit(73)
'''
    result = subprocess.run([sys.executable, '-B', '-c', script, module.__file__, path, phase, *args])
    assert result.returncode == 73
    expected = {path} if phase == 'after' else set()
    root = tmp_path if sys.platform == 'linux' else tmp_path / 'data'
    assert {p for p in root.rglob('*') if p.is_file()} == expected
    if phase == 'before':
        module.publish(*args, path, 'first')
    assert path.stat().st_nlink == 1
    assert path.read_text() == (json.dumps('first') if not args else 'first')
