"""Persist Node identity before attempting a potentially interrupted registration."""
import ipaddress
import json
import os
import subprocess
import sys
import tempfile
import uuid
from datetime import timedelta
from pathlib import Path

CERT_RENEWAL_WINDOW = timedelta(days=30)


def openssl(*args):
    return subprocess.run(['openssl', *args], capture_output=True)


def create_project(project, instance, panel, address):
    ipaddress.IPv4Address(address)
    with tempfile.TemporaryDirectory(dir=project.parent) as tmp:
        staged = Path(tmp) / 'project'
        staged.mkdir(mode=0o700)
        data = staged / 'data'
        (data / 'certs').mkdir(parents=True)
        (data / 'node.env').write_text(f'API_KEY={uuid.uuid4()}\n')
        (data / 'identity.json').write_text(json.dumps(dict(name=instance, panel=panel)))
        (data / 'pending').touch()
        issue(data, address)
        if os.path.lexists(project):
            raise FileExistsError(project)
        staged.rename(project)


def prepare(data, panel, address):
    ipaddress.IPv4Address(address)
    identity = json.loads((data / 'identity.json').read_text())
    if identity['panel'] != panel:
        raise ValueError('Panel reference changed; use restore to verify the existing binding')
    cert = data / 'certs/ssl_cert.pem'
    key = data / 'certs/ssl_key.pem'
    public = openssl('x509', '-in', cert, '-pubkey', '-noout')
    public.check_returncode()
    if public.stdout != openssl('pkey', '-in', key, '-pubout').stdout:
        raise ValueError('Certificate does not match the Node key')
    address_check = openssl('x509', '-in', cert, '-noout', '-checkip', address)
    renewal_seconds = str(int(CERT_RENEWAL_WINDOW.total_seconds()))
    if (b'does match' not in address_check.stdout
            or openssl('x509', '-in', cert, '-checkend', renewal_seconds).returncode):
        # Until registration succeeds, the Panel may still trust the first certificate we replaced.
        previous = data / 'previous.pem'
        if not previous.exists():
            previous.write_bytes(cert.read_bytes())
        issue(data, address)
    return identity


def issue(data, address):
    certs = data / 'certs'
    key = certs / 'ssl_key.pem'
    args = ['-key', key] if key.exists() else ['-newkey', 'rsa:2048', '-nodes', '-keyout', key]
    openssl('req', '-x509', '-new', *args, '-days', '365', '-subj', '/CN=infrahub-node',
            '-addext', f'subjectAltName=IP:{address}', '-out', certs / 'new.pem').check_returncode()
    (certs / 'new.pem').replace(certs / 'ssl_cert.pem')


def registration(data, panel, address, port, core):
    identity = prepare(data, panel, address)
    prefix, value = (data / 'node.env').read_text().strip().split('=', 1)
    if prefix != 'API_KEY' or str(uuid.UUID(value)) != value:
        raise ValueError('Invalid Node credential')
    previous = data / 'previous.pem'
    binding = data / 'binding'
    return dict(node=dict(name=identity['name'], address=address, port=int(port), core_config_id=int(core),
                          server_ca=(data / 'certs/ssl_cert.pem').read_text(), api_key=value),
                binding=int(binding.read_text()) if binding.exists() else None,
                previous_ca=previous.read_text() if previous.exists() else '')


if __name__ == '__main__':
    os.umask(0o077)
    action, directory, *arguments = sys.argv[1:]
    if action == 'create':
        create_project(Path(directory), *arguments)
    elif action == 'register':
        print(json.dumps(registration(Path(directory), *arguments)))
    else:
        sys.exit('Unknown Node action')
