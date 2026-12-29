#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    inventory: { type: 'string' },
    'ssh-common-args': { type: 'string' },
    'extra-vars': { type: 'string' },
    K: { type: 'boolean', short: 'K' },
  },
});
const inventory = values.inventory;
const playbook = positionals[0];
const log = process.env.INFRAHUB_STUB_LOG;
if (!log || !inventory || !playbook || !values['extra-vars'])
  throw new Error('Missing playbook arguments');
const {
  infrahub_service: service,
  infrahub_snapshot: id,
  infrahub_snapshots: requested,
  infrahub_staging: staging,
  infrahub_result_dir: resultDir,
} = parse(readFileSync(values['extra-vars'].slice(1), 'utf8'), { logLevel: 'error' });
const [selected, providers] = readFileSync(inventory, 'utf8').split('[providers]\n');
function inventoryHosts(group: string) {
  return group
    .split('\n')
    .filter((line) => line && !line.startsWith('['))
    .map((line) => {
      const [host, connection] = line.split(' ');
      if (connection !== 'ansible_connection=ssh') throw new Error('Missing SSH transport');
      return host;
    });
}
const hosts = inventoryHosts(selected!);
const sshArgs = values['ssh-common-args'];
appendFileSync(
  log,
  JSON.stringify({
    inventory,
    playbook,
    hosts,
    service,
    providers: providers && inventoryHosts(providers),
    askBecomePass: values.K,
    sshArgs,
  }) + '\n',
);

const data = 'test archive';
const digest = createHash('sha256').update(data).digest('hex');
if (playbook.endsWith('/catalog.yml')) {
  writeFileSync(join(resultDir, 'catalog'), JSON.stringify([{ id, size: data.length, digest }]));
  process.exit(0);
}
if (playbook.endsWith('/pull.yml')) {
  for (const snapshot of requested) {
    const directory = join(staging, snapshot);
    mkdirSync(directory);
    writeFileSync(join(directory, 'backup.tar.gz'), data);
    writeFileSync(join(directory, 'backup.tar.gz.sha256'), digest);
  }
}
for (const host of hosts) {
  if (playbook.endsWith('/restore.yml'))
    writeFileSync(join(resultDir, `${host}.retained`), '/previous/project');
  if (
    host === process.env.INFRAHUB_STUB_SKIP_HOST &&
    (!process.env.INFRAHUB_STUB_SKIP_SERVICE ||
      service === process.env.INFRAHUB_STUB_SKIP_SERVICE) &&
    playbook.endsWith(process.env.INFRAHUB_STUB_SKIP_PLAY ?? '')
  )
    continue;
  const result = playbook.endsWith('/check.yml')
    ? { host, pending: ['Docker', 'Compose'] }
    : { host, changed: true };
  if (playbook.endsWith('/backup.yml'))
    Object.assign(result, {
      backup: { id: 'first', path: '/remote/first/backup.tar.gz', ignored: 'private' },
    });
  writeFileSync(join(resultDir, `${host}.json`), JSON.stringify(result));
}
