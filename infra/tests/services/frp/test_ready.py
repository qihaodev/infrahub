import importlib.util
import subprocess
from pathlib import Path

import pytest


source = Path(__file__).parents[3] / 'ansible/services/__frp/ready.py'
spec = importlib.util.spec_from_file_location('ready', source)
ready = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ready)


FIRST = dict(name='one', status='running', remote_addr='relay:9000', err='')
SECOND = dict(name='two', status='running', remote_addr='relay:9001', err='')


def test_all_declared_mappings_must_be_running_on_their_own_ports():
    expected = {'one': 9000, 'two': 9001}
    ready.check_proxies(expected, {'tcp': [SECOND, FIRST]})
    for status in [
        {}, None, {'tcp': [FIRST]}, {'tcp': [FIRST, FIRST]},
        {'tcp': [FIRST, dict(SECOND, remote_addr='relay:9000')]},
        {'tcp': [FIRST, dict(SECOND, status='start error', err='sensitive details')]},
        {'tcp': [FIRST, dict(SECOND, status='wait start')]},
    ]:
        with pytest.raises(ready.NotReady) as exc:
            ready.check_proxies(expected, status)
        assert 'sensitive' not in str(exc.value)
    ready.check_proxies(expected, {'tcp': [FIRST, SECOND]})


def test_client_checks_container_owned_loopback_and_detects_restart(monkeypatch):
    ids = iter(['a', 'b'])
    sockets = ['LISTEN 0 4096 0.0.0.0:7400 0.0.0.0:* users:(("other",pid=123,fd=3))']

    def output(*args):
        if args[0] == 'ss':
            return '\n'.join(sockets)
        assert args[:2] == ('docker', 'inspect')
        return f'{next(ids, "b")} running 123 start host'

    monkeypatch.setattr(ready, 'output', output)
    monkeypatch.setattr(ready, 'proxy_status', lambda *_: {'tcp': [FIRST]})
    with pytest.raises(ready.NotReady, match='listener'):
        ready.check_listener('123', 7400, loopback=True)
    sockets.append('LISTEN 0 4096 127.0.0.1:7400 0.0.0.0:* users:(("frpc",pid=123,fd=3))')
    target = (7400, 'auth', None, {'one': 9000})
    with pytest.raises(ready.NotReady, match='container changed'):
        ready.check('client', 'frpc', target)
    ready.check('client', 'frpc', target)


def test_docker_errors_do_not_leak_output(monkeypatch):
    def fail(*args, **kwargs):
        raise subprocess.CalledProcessError(1, args, output='sensitive details')

    monkeypatch.setattr(subprocess, 'run', fail)
    with pytest.raises(ready.NotReady, match='docker inspect failed') as exc:
        ready.output('docker', 'inspect', 'client')
    assert 'sensitive' not in str(exc.value)


def test_listener_requires_process_ownership_and_ipv4_wildcard(monkeypatch):
    sockets = [
        'LISTEN 0 4096 0.0.0.0:7000 0.0.0.0:* users:(("frps",pid=1234,fd=3))',
        'LISTEN 0 4096 127.0.0.1:7000 0.0.0.0:* users:(("frps",pid=123,fd=4))',
        'LISTEN 0 4096 [::]:7000 [::]:* users:(("frps",pid=123,fd=5)) v6only:1',
    ]
    monkeypatch.setattr(ready, 'output', lambda *args: '\n'.join(sockets))
    with pytest.raises(ready.NotReady, match='listener'):
        ready.check_listener('123', 7000)
    ready.check_listener('1234', 7000)
    sockets.append('LISTEN 0 4096 *:7000 *:* users:(("frps",pid=123,fd=6)) v6only:0')
    ready.check_listener('123', 7000)
