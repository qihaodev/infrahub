import { hash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '@infrahub/infra';
import { expect, it, onTestFinished, vi } from 'vitest';

const password = `inventory-canary: '" \\ $ {{ untouched }} 空格 `;
const inventoryScript = fileURLToPath(new URL('../ansible/inventory.sh', import.meta.url));
const yaml = createRequire(import.meta.url).resolve('yaml');

it('混合部署按主机识别 root，密码仅经 stdin 提供给勾选的普通用户主机', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'infra-ssh-password-'));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  const config = join(dir, 'infra.yml');
  await writeFile(
    config,
    `services: {first: {use: cliproxyapi}, second: {use: cliproxyapi}}
targets: {one: [first], two: [second]}
`,
  );
  const temp = join(dir, 'tmp');
  await mkdir(temp);
  await writeFile(join(dir, 'ansible-playbook'), playbook, { mode: 0o700 });
  const sshConfig = join(dir, 'ssh_config');
  await writeFile(sshConfig, 'Host two\n  User root\n');
  await writeFile(
    join(dir, 'ssh'),
    `#!/bin/sh
[ "$1" = -G ] && [ "$2" = -F ] && [ "$3" = "${sshConfig}" ] || exit 1
case "$4" in
  one) echo 'user deploy' ;;
  two) echo 'user root' ;;
esac
`,
    { mode: 0o700 },
  );
  vi.stubEnv('ANSIBLE_REMOTE_USER', undefined);
  vi.stubEnv('TMPDIR', temp);
  vi.stubEnv('PATH', dir);
  vi.stubEnv('ANSIBLE_ASK_PASS', 'true');
  vi.stubEnv('ANSIBLE_BECOME_ASK_PASS', 'true');

  let output = '';
  const result = await run(
    { kind: 'deploy', filters: {} },
    {
      config,
      sshPassword: { hosts: ['one'], password },
      onOutput(chunk) {
        output += chunk;
      },
    },
  );
  expect(result.status, output).toBe('ok');
  expect(output).toContain('JSON: one,two');
  expect(output).toContain('INI: two');
});

const playbook = String.raw`#!${process.execPath}
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { hash } = require('node:crypto');
const { readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { parse } = require(${JSON.stringify(yaml)});
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const inventory = arg('--inventory');
const vars = parse(readFileSync(arg('--extra-vars').slice(1), 'utf8'));
const marker = 'inventory-canary';
assert(!JSON.stringify(process.argv).includes(marker), 'password in argv');
assert(!JSON.stringify(process.env).includes(marker), 'password in env');
assert.equal(process.env.ANSIBLE_ASK_PASS, 'false');
assert.equal(process.env.ANSIBLE_BECOME_ASK_PASS, 'false');
for (const file of readdirSync(process.env.TMPDIR, { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  const path = join(file.parentPath, file.name);
  assert(!readFileSync(path).includes(marker), 'password in ' + path);
}

const input = readFileSync(0, 'utf8');
let hosts;
if (vars.infrahub_service === 'second') {
  assert.equal(input, '');
  assert.match(inventory, /\.ini$/);
  const ini = readFileSync(inventory, 'utf8');
  assert.match(ini, /^two ansible_connection=ssh ansible_user=.*root/m);
  assert.doesNotMatch(ini, /ansible_password/);
  hosts = ['two'];
  console.log('INI: two');
} else {
  assert.equal(inventory, ${JSON.stringify(inventoryScript)});
  const listed = execFileSync(inventory, ['--list'], {
    input, encoding: 'utf8', env: { PATH: '/bin:/usr/bin' },
  });
  assert.equal(listed, input);
  const data = JSON.parse(listed);
  hosts = data.targets.hosts.sort();
  assert.deepEqual(hosts, vars.infrahub_service ? ['one'] : ['one', 'two']);
  assert.deepEqual(data.providers.hosts, []);
  const { one, two } = data._meta.hostvars;
  assert.equal(one.ansible_user, undefined);
  if (hosts.includes('two')) assert.match(two.ansible_user, /root/);
  assert.deepEqual(Object.keys(one.ansible_password), ['__ansible_unsafe']);
  assert.equal(hash('sha256', one.ansible_password.__ansible_unsafe), '${hash('sha256', password)}');
  delete one.ansible_password;
  assert.doesNotMatch(JSON.stringify(data), /ansible_password|inventory-canary/);
  console.log('JSON: ' + hosts.join(','));
}
for (const host of hosts) {
  writeFileSync(join(vars.infrahub_result_dir, host + '.json'), JSON.stringify({ host }));
}
`;
