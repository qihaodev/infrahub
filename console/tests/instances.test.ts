import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InstanceChange, InstanceEditor, InstancePreview } from '@infrahub/infra';
import { expect, it, onTestFinished } from 'vitest';
import { createApp } from '../src/server/app.ts';

const host = 'localhost:4317';
const origin = `http://${host}`;
const headers = { Host: host, Origin: origin, 'X-InfraHub': 'console' };
const url = `${origin}/api/instances`;
const declaration = `services:
  monitor: {use: beszel-hub, config: {owner_email: owner@example.org}}
  sensor: {use: beszel-agent}
  spare: {use: beszel-hub, config: {owner_email: spare@example.org}}
targets:
  east: [monitor]
  north: [monitor]
  west: [{sensor: {hub: monitor@east}}]
`;
const sensor = { name: 'sensor', target: 'west' };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-instances-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'inventory.yml');
  writeFileSync(config, declaration);
  const app = createApp({ config, port: 4317 });

  async function open(): Promise<InstanceEditor> {
    const response = await app.request(url, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    return response.json();
  }

  function post(path: string, body: unknown) {
    return app.request(`${url}/${path}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function preview(body: {
    change: InstanceChange;
    revision: string;
  }): Promise<InstancePreview> {
    const response = await post('preview', body);
    expect(response.status).toBe(200);
    return response.json();
  }

  return { config, open, post, preview };
}

it('只返回实例编辑所需数据，候选仅含已绑定的匹配实例，不暴露服务配置', async () => {
  const { open } = setup();
  const editor = await open();
  expect(editor).toEqual({
    revision: expect.any(String),
    hosts: ['east', 'north', 'west'],
    services: [
      { name: 'monitor', use: 'beszel-hub', roles: [] },
      {
        name: 'sensor',
        use: 'beszel-agent',
        roles: [{ role: 'hub', use: 'beszel-hub', candidates: ['monitor@east', 'monitor@north'] }],
      },
      { name: 'spare', use: 'beszel-hub', roles: [] },
    ],
    instances: [
      { name: 'monitor', target: 'east', dependencies: {} },
      { name: 'monitor', target: 'north', dependencies: {} },
      { ...sensor, dependencies: { hub: 'monitor@east' } },
    ],
  });
  expect(JSON.stringify(editor)).not.toContain('@example.org');
});

it('预览展示依赖调整前后的完整引用，同一版本只能保存一次', async () => {
  const { config, open, post, preview } = setup();
  const { revision } = await open();
  const dependencies = { hub: 'monitor@north' };
  const change: InstanceChange = { kind: 'edit', ...sensor, dependencies };
  const body = { change, revision };
  expect(await preview(body)).toEqual({
    kind: 'edit',
    ...sensor,
    use: 'beszel-agent',
    before: { hub: 'monitor@east' },
    after: dependencies,
  });
  expect(readFileSync(config, 'utf8')).toBe(declaration);
  expect((await post('save', { id: 'old-preview' })).status).toBe(400);
  const response = await post('save', body);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect((await post('save', body)).status).toBe(409);
  expect((await open()).instances).toContainEqual({ ...sensor, dependencies });
});

it.each(['preview', 'save'])('%s 拒绝解绑仍被引用的提供方，错误不回显配置', async (path) => {
  const { config, open, post } = setup();
  const { revision } = await open();
  const change = { kind: 'remove', name: 'monitor', target: 'east' };
  const response = await post(path, { change, revision });
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: expect.not.stringContaining('@example.org') });
  expect(readFileSync(config, 'utf8')).toBe(declaration);
});

it('即使仅服务配置被外部修改，保存和重新预览也拒绝旧版本', async () => {
  const { config, open, post, preview } = setup();
  const { revision } = await open();
  const change: InstanceChange = { kind: 'add', name: 'spare', target: 'west', dependencies: {} };
  const body = { change, revision };
  await preview(body);
  const external = declaration.replace('spare@example.org', 'external@example.org');
  writeFileSync(config, external);
  expect((await post('save', body)).status).toBe(409);
  expect((await post('preview', body)).status).toBe(409);
  expect(readFileSync(config, 'utf8')).toBe(external);
});
