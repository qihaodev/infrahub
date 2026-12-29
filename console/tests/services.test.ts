import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { openServiceEditor, ServiceChange, ServicePreview } from '@infrahub/infra';
import { expect, it, onTestFinished } from 'vitest';
import { createApp } from '../src/server/app.ts';

const host = 'localhost:4317';
const origin = `http://${host}`;
const headers = { Host: host, Origin: origin, 'X-InfraHub': 'console' };
const declaration = `services:
  monitor: {use: beszel-hub, config: {owner_email: owner@example.org}}
  spare: {use: beszel-hub, config: {owner_email: spare@example.org}}
targets:
  one: [monitor]
`;
const monitor = { name: 'monitor', use: 'beszel-hub' };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-services-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'inventory.yml');
  writeFileSync(config, declaration);
  const app = createApp({ config, port: 4317 });

  function post(path: string, body: unknown, requestHeaders: Record<string, string> = headers) {
    return app.request(`${origin}/api/services/${path}`, {
      method: 'POST',
      headers: { ...requestHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function open(name?: string): Promise<ReturnType<typeof openServiceEditor>> {
    const response = await post('open', { name });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    return response.json();
  }

  async function preview(body: {
    change: ServiceChange;
    revision: string;
  }): Promise<ServicePreview> {
    const response = await post('preview', body);
    expect(response.status).toBe(200);
    return response.json();
  }

  return { app, config, post, open, preview };
}

it('读取服务配置要求同源请求和控制台请求头', async () => {
  const { post } = setup();
  const body = { name: 'monitor' };
  const crossOrigin = await post('open', body, { ...headers, Origin: 'http://localhost:4318' });
  expect(crossOrigin.status).toBe(403);
  expect((await post('open', body, { Host: host, Origin: origin })).status).toBe(403);
});

it('默认只返回版本和定义，指定服务后仅读取该服务未填充默认值的配置', async () => {
  const { open } = setup();
  const editor = await open();
  expect(editor).toEqual({
    revision: expect.any(String),
    definitions: expect.arrayContaining([
      expect.objectContaining({ use: 'beszel-hub', config: expect.any(Object) }),
    ]),
  });
  expect(JSON.stringify(editor)).not.toContain('@example.org');
  expect(await open('monitor')).toEqual({
    ...editor,
    service: { ...monitor, config: { owner_email: 'owner@example.org' } },
  });
});

it('编辑预览仅列出变更字段和受影响主机，其他预览不影响保存', async () => {
  const { config, open, preview, post } = setup();
  const { revision } = await open('monitor');
  const service = { ...monitor, config: { owner_email: 'updated@example.org' } };
  const change: ServiceChange = { kind: 'edit', ...service };
  const body = { change, revision };
  expect(await preview(body)).toEqual({
    kind: 'edit',
    ...monitor,
    fields: ['owner_email'],
    targets: ['one'],
  });
  await preview({ change: { kind: 'remove', name: 'spare' }, revision });
  expect(readFileSync(config, 'utf8')).toBe(declaration);
  expect((await post('save', { id: 'old-preview' })).status).toBe(400);
  const response = await post('save', body);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect((await post('save', body)).status).toBe(409);
  expect((await open('monitor')).service).toEqual(service);
  expect((await open('spare')).service?.name).toBe('spare');
});

it('拒绝移除已绑定服务，允许移除未绑定服务', async () => {
  const { app, open, post } = setup();
  const { revision } = await open();
  const bound = { change: { kind: 'remove', name: 'monitor' }, revision };
  expect((await post('preview', bound)).status).toBe(422);
  expect((await post('save', bound)).status).toBe(422);
  const unbound = { change: { kind: 'remove', name: 'spare' }, revision };
  expect((await post('save', unbound)).status).toBe(200);
  const inventory = await app.request(`${origin}/api/inventory`, { headers });
  expect((await inventory.json()).services).toEqual([expect.objectContaining(monitor)]);
});

it('新增服务预览后声明发生变化，保存时不覆盖外部修改', async () => {
  const { config, open, preview, post } = setup();
  const { revision } = await open();
  const change: ServiceChange = { kind: 'add', name: 'sensor', use: 'beszel-agent', config: {} };
  const body = { change, revision };
  await preview(body);
  const external = declaration.replace('owner@example.org', 'external@example.org');
  writeFileSync(config, external);
  expect((await post('save', body)).status).toBe(409);
  expect((await post('preview', body)).status).toBe(409);
  expect(readFileSync(config, 'utf8')).toBe(external);
});

it.each(['preview', 'save'])('%s 校验配置，失败不回显原值', async (path) => {
  const { config, open, post } = setup();
  const { revision } = await open();
  const change = { kind: 'edit', ...monitor, config: { owner_email: 'private-marker' } };
  const response = await post(path, { change, revision });
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: expect.not.stringContaining('private-marker') });
  expect(readFileSync(config, 'utf8')).toBe(declaration);
});
