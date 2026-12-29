import argparse
import os
import secrets
from pathlib import Path
from tempfile import TemporaryDirectory


# CLIProxyAPI replaces the bootstrap secret in config.yaml with bcrypt on first load.
CONFIG = '''config-version: 8
server:
  port: 8317
  commercial-mode: true
management:
  allow-remote: true
  secret-key: "{management_key}"
  disable-auto-update-panel: true
access:
  api-keys:
    - "{client_key}"
oauth:
  auth-dir: /data/auths
observability:
  logs:
    debug: false
    request-log: false
'''


def check_file(path):
    if path.is_symlink() or not path.is_file():
        raise SystemExit(f'Missing or unsafe CLIProxyAPI file: {path}')
    info = path.stat()
    if not info.st_size or info.st_nlink != 1 or info.st_mode & 0o077:
        raise SystemExit(f'Empty, linked or non-private CLIProxyAPI file: {path}')


def check(project):
    for directory in (project, project / 'data', project / 'data/auths', project / 'credentials'):
        if directory.is_symlink() or not directory.is_dir() or directory.stat().st_mode & 0o077:
            raise SystemExit(f'Missing or unsafe CLIProxyAPI directory: {directory}')
    for path in (project / 'data/config.yaml', project / 'credentials/management-key'):
        check_file(path)
    for path in (project / 'data/static', project / 'data/static/management.html'):
        if path.is_symlink():
            raise SystemExit(f'Unsafe management panel path: {path}')


def identify(project):
    # A damaged state directory must not prevent recovery of a managed instance.
    compose = project / 'compose.yml'
    env = project / '.env'
    if not compose.exists() or not env.exists():
        # Deployment may have stopped between atomic initialization and Compose setup.
        check(project)
        return
    check_file(compose)
    check_file(env)
    if ('  cliproxyapi:' not in compose.read_text().splitlines()
            or f'COMPOSE_PROJECT_NAME=infrahub-{project.name}' not in env.read_text().splitlines()):
        raise SystemExit('Unexpected CLIProxyAPI project')


def create(project):
    if project.is_symlink() or project.exists():
        raise SystemExit(f'Refusing to initialize an existing project: {project}')
    project.parent.mkdir(parents=True, exist_ok=True)
    # Publish both keys and the config together on the destination filesystem.
    with TemporaryDirectory(dir=project.parent) as temp:
        stage = Path(temp) / 'project'
        (stage / 'data/auths').mkdir(parents=True)
        (stage / 'credentials').mkdir()
        management_key = secrets.token_urlsafe(32)
        config = CONFIG.format(management_key=management_key, client_key=secrets.token_urlsafe(32))
        (stage / 'credentials/management-key').write_text(management_key, encoding='ascii')
        (stage / 'data/config.yaml').write_text(config, encoding='ascii')
        stage.rename(project)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['create', 'check', 'identify'])
    parser.add_argument('project', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    actions = {'create': create, 'check': check, 'identify': identify}
    actions[args.action](args.project)
