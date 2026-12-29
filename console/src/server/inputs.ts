import { hash } from 'node:crypto';
import { lstatSync, readFileSync, statSync, type Stats, unwatchFile, watchFile } from 'node:fs';
import { dirname, join } from 'node:path';

function sshPath(config: string) {
  return join(dirname(config), 'ssh_config');
}

function metadata(path: string, file = statSync(path, { bigint: true })) {
  if (!file.isFile()) throw new Error('Expected a regular file');
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
}

export function inputIdentity(config: string) {
  return `${metadata(config)}:${sshIdentity(config)}`;
}

// The planned callback is synchronous: the last check must finish before run opens a session.
export function snapshot(config: string, ssh = sshIdentity(config)) {
  const declaration = metadata(config);
  const digest = hash('sha256', readFileSync(config));
  return `${declaration}:${digest}:${ssh}`;
}

// Infra verifies the checksum twice. Also reject replacement of a valid pair between confirmations.
export function backupIdentity(path: string) {
  return [path, `${path}.sha256`]
    .map((file) => metadata(file, lstatSync(file, { bigint: true })))
    .join(':');
}

export function sshIdentity(config: string) {
  const ssh = sshPath(config);
  // Check the entry first so a dangling link never looks like an absent ssh_config.
  return lstatSync(ssh, { throwIfNoEntry: false }) ? metadata(ssh) : 'absent';
}

export function watchInputs(config: string, changed: () => void): () => void {
  const paths = [config, sshPath(config)];
  function notify(current: Stats, previous: Stats) {
    // watchFile also reports an initially absent ssh_config on subscription.
    if (current.nlink || previous.nlink) changed();
  }
  for (const path of paths) watchFile(path, { persistent: false, interval: 100 }, notify);
  return () => {
    for (const path of paths) unwatchFile(path, notify);
  };
}
