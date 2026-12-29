import json
import os
import subprocess
import sys
from pathlib import Path


START = Path(__file__).resolve().parents[3] / 'ansible/services/caddy/start.yml'
DOCKER = '''#!/bin/sh
set -eu
case "$1 $2" in
  'compose ps') echo container-id ;;
  'container inspect') echo "caddy:test $LIVE_IMAGE" ;;
  'image inspect') echo new ;;
  'compose up') cp conf/Caddyfile at-start ;;
  'exec infrahub-edge') printf '{"config":"%s"}' "$(cat "$PROJECT/at-start")" ;;
  'exec -i') cat > "$PROJECT/rejected"; exit 1 ;;
  *) exit 2 ;;
esac
'''


def start(tmp_path, live_image):
    project = tmp_path / 'edge'
    startup = project / 'conf/Caddyfile'
    startup.parent.mkdir(parents=True)
    startup.write_text('previous')
    docker = tmp_path / 'docker'
    docker.write_text(DOCKER)
    docker.chmod(0o700)
    play = tmp_path / 'play.yml'
    play.write_text(json.dumps([{
        'hosts': 'localhost', 'connection': 'local', 'gather_facts': False,
        'vars': {
            'ansible_python_interpreter': sys.executable,
            'project': str(project), 'container': 'infrahub-edge',
            'caddy_image': 'caddy:test', 'caddy_admin': 'unix//test.sock',
            'infrahub_config': {'caddyfile': 'candidate'}, 'candidate': {'stdout': '{"config":"candidate"}'},
        },
        'environment': {'PATH': f'{tmp_path}:/usr/bin:/bin', 'LIVE_IMAGE': live_image, 'PROJECT': str(project)},
        'tasks': [{'ansible.builtin.import_tasks': str(START)}],
    }]))
    return subprocess.run(['ansible-playbook', '-i', 'localhost,', play], cwd=tmp_path,
                          env={**os.environ, 'ANSIBLE_HOME': str(tmp_path / '.ansible')},
                          capture_output=True, text=True)


def test_retagged_image_starts_with_candidate_and_keeps_previous_file(tmp_path):
    result = start(tmp_path, live_image='old')
    assert result.returncode == 0, result.stdout + result.stderr
    assert (tmp_path / 'edge/at-start').read_text() == 'candidate'
    assert any(path.read_text() == 'previous' for path in (tmp_path / 'edge/conf').glob('Caddyfile*'))


def test_rejected_reload_does_not_change_startup_file(tmp_path):
    result = start(tmp_path, live_image='new')
    assert result.returncode != 0
    assert (tmp_path / 'edge/rejected').read_text() == 'candidate'
    assert (tmp_path / 'edge/conf/Caddyfile').read_text() == 'previous'
