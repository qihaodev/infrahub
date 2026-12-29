import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openManagementTunnel } from '@infrahub/infra';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/server/app.ts';

vi.mock('@infrahub/infra', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@infrahub/infra')>()),
  openManagementTunnel: vi.fn(),
}));

const host = 'localhost:4317';
const origin = `http://${host}`;
const headers = { Host: host, Origin: origin, 'X-InfraHub': 'console' };
const endpoint = `${origin}/api/tunnels`;
const instance = { service: 'monitor', target: 'one' };
const url = 'http://127.0.0.1:49152/';
const declaration = `services:
  monitor: {use: beszel-hub, config: {owner_email: owner@example.org}}
targets:
  one: [monitor]
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-tunnels-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'inventory.yml');
  writeFileSync(config, declaration);
  const closed = Promise.withResolvers<void>();
  const close = vi.fn(() => closed.resolve());
  vi.mocked(openManagementTunnel)
    .mockReset()
    .mockResolvedValue({ url, close, closed: closed.promise });
  const app = createApp({ config, port: 4317 });

  async function post(path: 'open' | 'close', body: unknown = instance, requestOrigin = origin) {
    return app.request(`${endpoint}/${path}`, {
      method: 'POST',
      headers: { ...headers, Origin: requestOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function list() {
    const response = await app.request(endpoint, { headers });
    expect(response.status).toBe(200);
    return response.json();
  }

  return { config, post, list, close, exit: closed.resolve, closeAll: app.closeTunnels };
}

it('重复打开同一实例复用隧道，关闭后从列表移除', async () => {
  const { config, post, list, close, exit, closeAll } = setup();
  close.mockImplementation(() => {});
  const first = await post('open');
  const second = await post('open');
  expect(await first.json()).toEqual({ url });
  expect(await second.json()).toEqual({ url });
  expect(openManagementTunnel).toHaveBeenCalledExactlyOnceWith(
    instance,
    config,
    expect.any(AbortSignal),
  );
  expect(await list()).toEqual([{ ...instance, url }]);

  const responded = vi.fn();
  const pending = post('close').then((response) => {
    responded();
    return response;
  });
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  const drained = vi.fn();
  const shutdown = closeAll().then(drained);
  expect(await list()).toEqual([]);
  expect(responded).not.toHaveBeenCalled();
  expect(drained).not.toHaveBeenCalled();
  exit();
  await shutdown;
  const response = await pending;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(close).toHaveBeenCalledOnce();
  expect(await list()).toEqual([]);
});

it('建立中关闭会取消连接，并等待迟到的隧道退出', async () => {
  const { post, list } = setup();
  const opening = Promise.withResolvers<Awaited<ReturnType<typeof openManagementTunnel>>>();
  const closed = Promise.withResolvers<void>();
  const close = vi.fn();
  vi.mocked(openManagementTunnel).mockReturnValueOnce(opening.promise);
  const pending = post('open');
  await vi.waitFor(() => expect(openManagementTunnel).toHaveBeenCalledOnce());
  const signal = vi.mocked(openManagementTunnel).mock.calls[0]![2]!;
  const responded = vi.fn();
  const closing = post('close').then(responded);
  await vi.waitFor(() => expect(signal.aborted).toBe(true));
  opening.resolve({ url, close, closed: closed.promise });
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(responded).not.toHaveBeenCalled();
  closed.resolve();
  await closing;
  expect((await pending).status).toBe(422);
  expect(await list()).toEqual([]);
});

it('隧道意外退出后不再列出', async () => {
  const { post, list, exit, close } = setup();
  await post('open');
  expect(await list()).toEqual([{ ...instance, url }]);
  exit();
  await vi.waitFor(async () => expect(await list()).toEqual([]));
  expect(close).not.toHaveBeenCalled();
});

it('相邻 SSH 配置变化时主动关闭隧道', async () => {
  const { config, post, close, list } = setup();
  await post('open');
  writeFileSync(join(config, '..', 'ssh_config'), 'Host one\n  User other\n');
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(await list()).toEqual([]);
});

it('拒绝客户端指定端口或传入额外参数', async () => {
  const { post } = setup();
  expect((await post('open', { ...instance, port: 8080 })).status).toBe(400);
  expect((await post('open', { ...instance, args: ['-v'] })).status).toBe(400);
  expect((await post('close', { ...instance, port: 8080 })).status).toBe(400);
  expect(openManagementTunnel).not.toHaveBeenCalled();
});

it('打开失败不回显底层错误，也不留下隧道', async () => {
  const { post, list } = setup();
  vi.mocked(openManagementTunnel).mockRejectedValueOnce(new Error('private-marker'));
  const response = await post('open');
  expect(response.ok).toBe(false);
  const body = await response.text();
  expect(body).not.toContain('private-marker');
  expect(JSON.parse(body)).toMatchObject({ error: expect.any(String) });
  expect(await list()).toEqual([]);
});

it('拒绝跨源打开和关闭隧道', async () => {
  const { post } = setup();
  const other = 'http://localhost:4318';
  expect((await post('open', instance, other)).status).toBe(403);
  expect((await post('close', instance, other)).status).toBe(403);
  expect(openManagementTunnel).not.toHaveBeenCalled();
});
