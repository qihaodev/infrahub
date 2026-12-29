"""Render native frp JSON and expose only runtime credentials to the container."""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from identity import SERVER_NAME, load


def allowed(entry):
    if isinstance(entry, int):
        return {'single': entry}
    start, end = map(int, entry.split('-'))
    return {'start': start, 'end': end}


def configuration(component, config, server, state):
    tls = dict(certFile='/etc/frp/id.pem', keyFile='/etc/frp/id.key', trustedCaFile='/etc/frp/ca.pem')
    auth = dict(method='token', additionalScopes=['HeartBeats', 'NewWorkConns'],
                tokenSource=dict(type='file', file=dict(path='/etc/frp/token')))
    base = dict(auth=auth, transport=dict(tls=tls), log=dict(disablePrintColor=True))
    if component == 'frps':
        if not config['allow_ports']:
            raise ValueError('Empty allowPorts would authorize all ports')
        tls.update(force=True)
        return dict(base, bindAddr='0.0.0.0', bindPort=config['bind_port'], proxyBindAddr='127.0.0.1',
                    allowPorts=[allowed(entry) for entry in config['allow_ports']])
    tls.update(enable=True, serverName=SERVER_NAME)
    prefix = hashlib.sha256(state['name'].encode()).hexdigest()[:24]
    proxies = [dict(name=prefix + '-' + p['name'], type='tcp', localIP=p['local_ip'],
                    localPort=p['local_port'], remotePort=p['remote_port']) for p in config['proxies']]
    admin = dict(addr='127.0.0.1', port=config['admin_port'], user='infrahub',
                 password=state['admin']['password'],
                 tls=dict(certFile='/etc/frp/admin.pem', keyFile='/etc/frp/admin.key'))
    return dict(base, serverAddr=server['server_addr'], serverPort=server['bind_port'],
                webServer=admin, loginFailExit=False, proxies=proxies)


def running_revision(project):
    return subprocess.run(
        ['docker', 'inspect', '--type', 'container', '--format',
         '{{index .Config.Labels "infrahub.frp.revision"}}', 'infrahub-' + project.name],
        check=True, capture_output=True, text=True,
    ).stdout.strip()


def render(project, component, config, server):
    state = load(project / 'data/identity.json', component, require_current=True)
    settings = configuration(component, config, server, state)
    files = {'config.json': json.dumps(settings, sort_keys=True), 'token': state['token'],
             'id.key': state['key'], 'id.pem': state['cert'], 'ca.pem': state['ca']}
    if component == 'frpc':
        files['admin.pem'] = state['admin']['cert']
        files['admin.key'] = state['admin']['key']
    return files


def runtime_directory(project):
    runtime = project / 'run'
    if runtime.is_symlink():
        raise ValueError('Unsafe runtime directory')
    return runtime


def runtime_revision(files):
    return hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()


def check_runtime(project, files):
    runtime = runtime_directory(project)
    revision = runtime_revision(files)
    # A failed deploy can leave new files on disk while the old container keeps serving.
    if running_revision(project) != revision or any(
        (runtime / name).read_text() != content for name, content in files.items()
    ):
        raise ValueError('Gateway state differs from declaration; deploy frps first')


def write_runtime(project, files):
    runtime = runtime_directory(project)
    revision = runtime_revision(files)
    runtime.mkdir(exist_ok=True)
    runtime.chmod(0o711)
    changed = False
    for name, content in files.items():
        target = runtime / name
        if target.is_file() and not target.is_symlink() and target.read_text() == content:
            stat = target.stat()
            if stat.st_uid == 65534 and stat.st_mode & 0o777 == 0o400:
                continue
        with tempfile.TemporaryDirectory(dir=project) as tmp:
            candidate = Path(tmp) / name
            candidate.write_text(content)
            candidate.chmod(0o400)
            os.chown(candidate, 65534, 65534)
            candidate.replace(target)
        changed = True
    return dict(revision=revision, changed=changed)


if __name__ == '__main__':
    os.umask(0o077)
    project = Path(__file__).resolve().parent
    files = render(project, sys.argv[1], **json.load(sys.stdin))
    action = check_runtime if sys.argv[2:] == ['check'] else write_runtime
    print(json.dumps(action(project, files)))
