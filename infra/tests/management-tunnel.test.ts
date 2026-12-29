import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openManagementTunnel } from '@infrahub/infra';
import { expect, it, onTestFinished, vi } from 'vitest';

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'infra-management-'));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  const config = join(dir, 'infra.yml');
  await writeFile(
    config,
    `services:
  proxy: {use: cliproxyapi, config: {app_port: 18317}}
  xray: {use: 3x-ui}
  hub: {use: beszel-hub, config: {owner_email: owner@example.com}}
  panel: {use: pasarguard-panel}
  web: {use: caddy, config: {caddyfile: ':80 { respond ok }'}}
targets: {one: [proxy, xray, hub, panel], two: [web]}
`,
  );
  await writeFile(join(dir, 'ssh_config'), 'Host one\n  User deploy\n');
  await writeFile(join(dir, 'ssh'), ssh, { mode: 0o700 });
  vi.stubEnv('PATH', dir);
  return { dir, config };
}

it.each([
  ['proxy', 18317, '/management.html'],
  ['xray', 2053, '/'],
  ['hub', 8090, '/'],
  ['panel', 8000, '/'],
])(
  '%s 仅通过严格校验的 SSH 回环转发访问管理入口，关闭后回收主连接',
  async (service, port, path) => {
    const { dir, config } = await workspace();
    const tunnel = await openManagementTunnel({ service, target: 'one' }, config);
    let socket: string;
    try {
      const url = new URL(tunnel.url);
      expect(url.origin).toMatch(/^http:\/\/[a-z0-9-]+\.localhost:\d+$/);
      expect(url.pathname).toBe(path);
      const master: string[] = JSON.parse(await readFile(join(dir, 'master.json'), 'utf8'));
      expect(master).toEqual(expect.arrayContaining(['-M', '-N', '-S', '-F']));
      expect(master[master.indexOf('-F') + 1]).toBe(join(dir, 'ssh_config'));
      const options = master.flatMap((arg, i) => (arg === '-o' ? [master[i + 1]] : []));
      expect(options).toEqual(
        expect.arrayContaining([
          'BatchMode=yes',
          'StrictHostKeyChecking=yes',
          'ClearAllForwardings=yes',
        ]),
      );
      expect(master.at(-1)).toBe('one');
      socket = master[master.indexOf('-S') + 1]!;
      expect(JSON.parse(await readFile(join(dir, 'forward.json'), 'utf8'))).toEqual([
        '-F',
        'none',
        '-S',
        socket,
        '-O',
        'forward',
        '-L',
        `127.0.0.1:${url.port}:127.0.0.1:${port}`,
        'one',
      ]);
      expect(existsSync(socket)).toBe(true);
    } finally {
      tunnel.close();
      await tunnel.closed;
    }
    expect(existsSync(join(dir, 'terminated'))).toBe(true);
    expect(existsSync(dirname(socket))).toBe(false);
  },
);

it('建立中取消会在拒绝请求前回收不响应终止信号的主连接和目录', async () => {
  const { dir, config } = await workspace();
  await writeFile(join(dir, 'stall'), '');
  const controller = new AbortController();
  const opening = openManagementTunnel(
    { service: 'proxy', target: 'one' },
    config,
    controller.signal,
  );
  await vi.waitFor(() => expect(existsSync(join(dir, 'master.json'))).toBe(true));
  const args: string[] = JSON.parse(await readFile(join(dir, 'master.json'), 'utf8'));
  const socket = args[args.indexOf('-S') + 1]!;
  controller.abort();
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
  expect(existsSync(dirname(socket))).toBe(false);
});

it('未绑定、无管理入口和非法实例请求均在启动 SSH 前拒绝', async () => {
  const { dir, config } = await workspace();
  await expect(openManagementTunnel({ service: 'proxy', target: 'two' }, config)).rejects.toThrow(
    'does not declare host',
  );
  await expect(openManagementTunnel({ service: 'web', target: 'two' }, config)).rejects.toThrow(
    'No management endpoint',
  );
  await expect(openManagementTunnel({ service: 'proxy', target: '-V' }, config)).rejects.toThrow(
    'Invalid instance',
  );
  expect(existsSync(join(dir, 'master.json'))).toBe(false);
  expect(existsSync(join(dir, 'forward.json'))).toBe(false);
});

const ssh = `#!${process.execPath}
const { existsSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('-M')) {
  const stall = existsSync(__dirname + '/stall');
  process.on('SIGTERM', () => {
    if (stall) return;
    writeFileSync(__dirname + '/terminated', '');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000);
  writeFileSync(__dirname + '/master.json', JSON.stringify(args));
  if (!stall) writeFileSync(args[args.indexOf('-S') + 1], '');
} else {
  writeFileSync(__dirname + '/forward.json', JSON.stringify(args));
}
`;
