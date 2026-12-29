import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createApp } from '../src/server/app.ts';

const host = '127.0.0.1:4317';
const url = `http://${host}/api/inventory`;
const headers = { Host: host, 'X-InfraHub': 'console' };
const declaration = `services:
  monitor: {use: beszel-hub, config: {owner_email: owner@example.org}}
  sensor: {use: beszel-agent}
  web:
    use: caddy
    config:
      caddyfile: |
        :80 {
          respond "console-test-marker"
        }
targets:
  one: [monitor, {sensor: {hub: monitor@one}}]
  idle: []
  two: [{sensor: {hub: monitor@one}}]
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-console-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'inventory.yml');
  writeFileSync(config, declaration);
  return { app: createApp({ config, port: 4317 }), config };
}

it('清单不泄露私有配置，保留空主机、默认端口、未绑定服务及多机实例的完整依赖引用', async () => {
  const { app } = setup();
  const response = await app.request(url, { headers });
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).not.toMatch(/owner_email|owner@example\.org|console-test-marker/);
  const description = expect.stringMatching(/\S/);
  expect(JSON.parse(body)).toEqual({
    source: 'inventory.yml',
    revision: expect.any(String),
    hosts: ['one', 'idle', 'two'],
    services: [
      {
        name: 'monitor',
        use: 'beszel-hub',
        description,
        management: true,
        ports: [
          { key: 'app_port', value: 8090 },
          { key: 'agent_port', value: 8091 },
        ],
      },
      { name: 'sensor', use: 'beszel-agent', description, ports: [] },
      { name: 'web', use: 'caddy', description, ports: [] },
    ],
    instances: [
      { name: 'monitor', target: 'one', dependencies: {} },
      { name: 'sensor', target: 'one', dependencies: { hub: 'monitor@one' } },
      { name: 'sensor', target: 'two', dependencies: { hub: 'monitor@one' } },
    ],
  });
});

function initialize(app: ReturnType<typeof createApp>, body = {}) {
  return app.request(`http://${host}/api/workspace/initialize`, {
    method: 'POST',
    headers: { ...headers, Origin: `http://${host}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

it('缺少声明时只在明确确认后创建指定的空工作区，保留已有 SSH 配置', async () => {
  const { app, config } = setup();
  rmSync(config);
  const ssh = join(config, '..', 'ssh_config');
  writeFileSync(ssh, 'Host existing\n');
  const response = await app.request(url, { headers });
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ missing: 'inventory.yml' });
  expect((await initialize(app, { path: 'other.yml' })).status).toBe(400);
  expect(existsSync(config)).toBe(false);
  expect((await initialize(app)).status).toBe(201);
  expect(statSync(config).mode & 0o777).toBe(0o600);
  expect(readFileSync(config, 'utf8')).toMatch(
    /^# yaml-language-server: \$schema=.*\.cache\/schemas\/infra\.schema\.json\n/,
  );
  expect(readFileSync(ssh, 'utf8')).toBe('Host existing\n');
  expect(await (await app.request(url, { headers })).json()).toMatchObject({
    hosts: [],
    services: [],
    instances: [],
  });
  expect((await initialize(app)).status).toBe(409);
});

it('确认前出现无效声明、坏链接或中断标记时拒绝初始化', async () => {
  const { app, config } = setup();
  writeFileSync(config, 'services: [');
  expect((await app.request(url, { headers })).status).toBe(422);
  expect((await initialize(app)).status).toBe(409);
  expect(readFileSync(config, 'utf8')).toBe('services: [');
  rmSync(config);
  symlinkSync('missing.yml', config);
  expect((await app.request(url, { headers })).status).toBe(422);
  expect((await initialize(app)).status).toBe(409);
  expect(existsSync(join(config, '..', 'missing.yml'))).toBe(false);
  rmSync(config);
  mkdirSync(join(config, '..', '.infrahub-edit'));
  expect((await initialize(app)).status).toBe(409);
  expect(existsSync(config)).toBe(false);
});

it('空工作区返回空清单', async () => {
  const { app, config } = setup();
  writeFileSync(config, 'services: {}\ntargets: {}\n');

  const response = await app.request(url, { headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    source: 'inventory.yml',
    revision: expect.any(String),
    hosts: [],
    services: [],
    instances: [],
  });
});

it('刷新时重新校验声明，依赖失效时返回错误路径而非旧清单', async () => {
  const { app, config } = setup();
  expect((await app.request(url, { headers })).status).toBe(200);
  writeFileSync(config, declaration.replace('monitor@one', 'monitor@missing'));

  const response = await app.request(url, { headers });
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({
    error: expect.any(String),
    paths: [expect.stringContaining('hub')],
  });
});

it('清单校验失败时不回显含特殊字符的 YAML 键', async () => {
  const { app, config } = setup();
  writeFileSync(config, declaration.replace('two:', 'private@marker:'));

  const response = await app.request(url, { headers });
  expect(response.status).toBe(422);
  const body = await response.text();
  expect(body).not.toContain('private@marker');
  expect(JSON.parse(body)).toMatchObject({ paths: ['targets.…'] });
});

it.each<[string, Record<string, string>]>([
  ['缺少 X-InfraHub', { Host: host }],
  ['错误 Host', { ...headers, Host: 'other.example:4317' }],
  ['非本机域名', { ...headers, Host: 'other.localhost:4317' }],
  ['不同回环来源', { ...headers, Origin: 'http://localhost:4317' }],
  ['跨源 Origin', { ...headers, Origin: 'http://127.0.0.1:4318' }],
])('拒绝%s的请求', async (_, requestHeaders) => {
  const { app } = setup();
  const response = await app.request(url, { headers: requestHeaders });
  expect(response.status).toBe(403);
});
