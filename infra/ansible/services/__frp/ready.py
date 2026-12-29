import base64
import http.client
import json
import ssl
import subprocess
import sys
import time
from pathlib import Path


class NotReady(Exception):
    pass


def read_target(project, component):
    runtime = project / 'run'
    try:
        config = json.loads((runtime / 'config.json').read_text(encoding='utf-8'))
        if component == 'frps':
            port = config['bindPort']
            if type(port) is int and 1 <= port <= 65535:
                return port
        else:
            admin = config['webServer']
            port = admin['port']
            proxies = config['proxies']
            expected = {p['name']: p['remotePort'] for p in proxies}
            if (admin['addr'] == '127.0.0.1' and type(port) is int and 1024 <= port <= 65535
                    and admin['user'] and admin['password'] and expected and len(expected) == len(proxies)):
                credentials = (admin['user'] + ':' + admin['password']).encode()
                auth = 'Basic ' + base64.b64encode(credentials).decode('ascii')
                context = ssl.create_default_context(cafile=str(runtime / 'admin.pem'))
                return port, auth, context, expected
    except (OSError, ValueError, TypeError, KeyError):
        pass
    sys.exit(f'{component}: cannot read valid readiness settings from {runtime}')


def output(*args):
    operation = 'docker ' + args[1] if args[0] == 'docker' else 'ss'
    try:
        return subprocess.run(
            args, check=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            encoding='utf-8', errors='replace', timeout=15,
        ).stdout
    except subprocess.TimeoutExpired:
        raise NotReady(f'{operation} timed out') from None
    except (OSError, subprocess.CalledProcessError):
        raise NotReady(f'{operation} failed; check availability and permissions') from None


def running(container):
    fields = '{{.Id}} {{.State.Status}} {{.State.Pid}} {{.State.StartedAt}} {{.HostConfig.NetworkMode}}'
    state = output('docker', 'inspect', '--type', 'container', '--format', fields, '--', container).split()
    if len(state) != 5:
        raise NotReady('invalid docker inspect response')
    identity, status, pid, started, network = state
    if status != 'running' or not pid.isdecimal() or pid == '0':
        raise NotReady('container is not running')
    if network != 'host':
        raise NotReady('container is not using host networking')
    return identity, pid, started


def check_listener(pid, port, *, loopback=False):
    # Host networking alone does not prove that this container owns the port.
    sockets = output('ss', '-Hlntep', 'sport', '=', f':{port}')
    for line in sockets.splitlines():
        fields = line.split()
        if len(fields) < 5 or fields[0] != 'LISTEN' or f'pid={pid},' not in line:
            continue
        local = fields[3]
        if loopback:
            if local == f'127.0.0.1:{port}':
                return
        elif local == f'0.0.0.0:{port}' or (local in (f'*:{port}', f'[::]:{port}') and 'v6only:0' in fields):
            return
    raise NotReady(f'no matching container-owned TCP listener on port {port}')


def proxy_status(port, auth, context):
    # Connect directly: never forward admin credentials through a proxy or redirect.
    connection = http.client.HTTPSConnection('127.0.0.1', port, context=context, timeout=3)
    try:
        connection.request('GET', '/api/status', headers={'Authorization': auth})
        response = connection.getresponse()
        if response.status != 200:
            raise NotReady(f'frpc status API returned HTTP {response.status}')
        return json.loads(response.read())
    except (OSError, http.client.HTTPException, ValueError):
        raise NotReady('cannot read authenticated frpc status') from None
    finally:
        connection.close()


def check_proxies(expected, status):
    entries = status.get('tcp') if isinstance(status, dict) else None
    if not isinstance(entries, list) or len(entries) != len(expected):
        raise NotReady('missing or unexpected TCP registrations')
    pending = expected.copy()
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get('name'), str):
            raise NotReady('invalid TCP registration')
        port = pending.pop(entry['name'], None)
        if port is None:
            raise NotReady('unexpected or duplicate TCP registration')
        if (entry.get('status') != 'running' or entry.get('err') or
                not str(entry.get('remote_addr')).endswith(f':{port}')):
            raise NotReady(f'TCP mapping on port {port} is not running as declared')


def check(container, component, target):
    before = running(container)
    pid = before[1]
    if component == 'frps':
        check_listener(pid, target)
    else:
        port, auth, context, expected = target
        check_listener(pid, port, loopback=True)
        check_proxies(expected, proxy_status(port, auth, context))
    if running(container) != before:
        raise NotReady('container changed during readiness check')


def main(args):
    if len(args) != 3 or args[1] not in ('frps', 'frpc') or not Path(args[2]).is_absolute():
        sys.exit('usage: python3 ready.py <container> <frps|frpc> <absolute-project-path>')
    container, component, project = args
    target = read_target(Path(project), component)
    deadline = time.monotonic() + 30
    while True:
        try:
            check(container, component, target)
            return
        except NotReady as error:
            if time.monotonic() >= deadline:
                sys.exit(f'{component} not ready: {error}')
            time.sleep(2)


if __name__ == '__main__':
    main(sys.argv[1:])
