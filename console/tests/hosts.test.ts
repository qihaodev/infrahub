import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, saveHostChange, type HostList, type RunResult } from '@infrahub/infra';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/server/app.ts';
import { watchInputs } from '../src/server/inputs.ts';

vi.mock('@infrahub/infra', async (importOriginal) => {
  const infra = await importOriginal<typeof import('@infrahub/infra')>();
  return { ...infra, run: vi.fn(), saveHostChange: vi.fn(infra.saveHostChange) };
});

vi.mock('../src/server/inputs.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/server/inputs.ts')>()),
  watchInputs: vi.fn(() => vi.fn()),
}));

const host = 'localhost:4317';
const origin = `http://${host}`;
const headers = { Host: host, Origin: origin, 'X-InfraHub': 'console' };
const connection = { hostname: 'two.example.org', port: 2222 };
const change = { kind: 'add', alias: 'two', connection };
const success: RunResult = { status: 'ok', rows: [], archives: [] };

function setup() {
  vi.mocked(run).mockReset().mockResolvedValue(success);
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-hosts-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'inventory.yml');
  writeFileSync(config, 'services: {}\ntargets: {one: []}\n');
  const app = createApp({ config, port: 4317 });

  function post(path: string, body: unknown) {
    return app.request(`${origin}/api/${path}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function list(): Promise<HostList> {
    const response = await app.request(`${origin}/api/hosts`, { headers });
    expect(response.status).toBe(200);
    return response.json();
  }

  async function previewTask(): Promise<{ id: string }> {
    const response = await post('preview', { kind: 'bootstrap', target: 'one' });
    expect(response.status).toBe(200);
    return response.json();
  }

  return { app, config, list, post, previewTask };
}

it('配置历史只返回摘要，恢复需通过版本校验，并使旧执行计划失效', async () => {
  const { app, config, post, list, previewTask } = setup();
  expect((await post('hosts/save', { change, revision: (await list()).revision })).status).toBe(
    200,
  );
  const review = await previewTask();
  const history = await app.request(`${origin}/api/history`, { headers });
  const text = await history.text();
  expect(text).not.toContain(connection.hostname);
  expect(text).not.toContain(config);
  expect(text).not.toContain('services:');
  const { revision, versions } = JSON.parse(text);
  expect(versions.map((v: { label: string }) => v.label)).toEqual([
    '添加主机 · two',
    '添加主机前 · two',
  ]);
  const restore = { revision, change: { id: versions[1].id } };
  expect(await (await post('history/preview', restore)).json()).toMatchObject({
    label: versions[1].label,
    ssh: 'remove',
    declaration: 'replace',
  });
  expect((await post('history/save', restore)).status).toBe(200);
  expect((await post('history/save', restore)).status).toBe(409);
  expect((await post('run', { id: review.id })).status).toBe(409);
  expect(await list()).toMatchObject({ hasSshConfig: false, hosts: [{ alias: 'one' }] });
});

it('清理告警随成功响应返回，不阻止旧计划失效', async () => {
  const { list, post, previewTask } = setup();
  const plan = await previewTask();
  vi.mocked(saveHostChange).mockReturnValueOnce({ warning: '历史清理失败' });
  const response = await post('hosts/save', { change, revision: (await list()).revision });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, warning: '历史清理失败' });
  expect((await post('run', { id: plan.id })).status).toBe(409);
});

it('主机列表和变更沿用控制台请求头和同源保护', async () => {
  const { app } = setup();
  const url = `${origin}/api/hosts`;
  expect((await app.request(url, { headers: { Host: host } })).status).toBe(403);
  const responses = await Promise.all(
    ['preview', 'save'].map((path) =>
      app.request(`${url}/${path}`, {
        method: 'POST',
        headers: { ...headers, Origin: 'http://localhost:4318' },
      }),
    ),
  );
  for (const response of responses) expect(response.status).toBe(403);
});

it('不同主机预览互不干扰且不写文件，保存采用请求中的变更', async () => {
  const { list, post } = setup();
  const before = await list();
  const body = { change, revision: before.revision };
  const first = await post('hosts/preview', body);
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({
    alias: 'two',
    kind: 'add',
    after: connection,
    ssh: 'create',
    createsSshConfig: true,
  });
  const second = await post('hosts/preview', {
    revision: before.revision,
    change: {
      ...change,
      alias: 'three',
      connection: { ...connection, hostname: 'three.example.org' },
    },
  });
  expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject({ alias: 'three' });
  expect(await list()).toEqual(before);
  expect((await post('hosts/save', body)).status).toBe(200);
  const { hosts } = await list();
  expect(hosts).toContainEqual({ alias: 'two', instances: 0, mode: 'local', connection });
  expect(hosts).not.toContainEqual(expect.objectContaining({ alias: 'three' }));
});

it('无需预览即可保存，同一版本并发保存只成功一次且使旧操作计划失效', async () => {
  const { list, previewTask, post } = setup();
  const before = await list();
  const operation = await previewTask();
  const save = () => post('hosts/save', { change, revision: before.revision });
  const responses = await Promise.all([save(), save()]);
  expect(responses.map((response) => response.status).toSorted()).toEqual([200, 409]);
  expect(await responses.find((response) => response.ok)!.json()).toEqual({ ok: true });
  const after = await list();
  expect(after.revision).not.toBe(before.revision);
  expect(after.hasSshConfig).toBe(true);
  expect((await post('run', { id: operation.id })).status).toBe(409);
  expect(run).not.toHaveBeenCalled();
});

it.each(['preview', 'save'])('主机 %s 严格限制字段，拒绝预览 ID 和敏感配置', async (path) => {
  const { list, post } = setup();
  const before = await list();
  const { revision } = before;
  const invalidBodies = [
    null,
    [change],
    { change },
    { change, revision: 1 },
    { id: 'old-preview' },
    { change, revision, id: 'old-preview' },
    { change, revision, config: 'other' },
  ];
  const responses = await Promise.all(invalidBodies.map((body) => post(`hosts/${path}`, body)));
  for (const response of responses) expect(response.status).toBe(400);
  const invalid = await post(`hosts/${path}`, {
    revision,
    change: { ...change, connection: { ...connection, password: 'secret-marker' } },
  });
  expect(invalid.status).toBe(422);
  expect(await invalid.text()).not.toContain('secret-marker');
  expect(await list()).toEqual(before);
});

it('保存时重新检查工作区版本，即使没有文件监听也不覆盖外部修改', async () => {
  const { config, list, post } = setup();
  const body = { change, revision: (await list()).revision };
  expect((await post('hosts/preview', body)).status).toBe(200);
  writeFileSync(config, 'services: {}\ntargets: {}\n');
  expect((await post('hosts/save', body)).status).toBe(409);
  expect((await post('hosts/preview', body)).status).toBe(409);
  expect((await list()).hosts).toEqual([]);
});

it('保存失败不回显内部错误，版本未变时可重试', async () => {
  const { list, post } = setup();
  const body = { change, revision: (await list()).revision };
  vi.mocked(saveHostChange).mockImplementationOnce(() => {
    throw new Error('private-marker');
  });
  const response = await post('hosts/save', body);
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: expect.not.stringContaining('private-marker') });
  expect((await post('hosts/save', body)).status).toBe(200);
});

it('任务执行期间允许读取，但拒绝保存和生成主机预览', async () => {
  const { list, post, previewTask } = setup();
  const before = await list();
  const body = { change, revision: before.revision };
  const operation = await previewTask();
  const pending = Promise.withResolvers<RunResult>();
  vi.mocked(run).mockReturnValueOnce(pending.promise);
  try {
    expect((await post('run', { id: operation.id })).status).toBe(202);
    expect((await post('hosts/save', body)).status).toBe(409);
    expect((await post('hosts/preview', body)).status).toBe(409);
    expect(await list()).toEqual(before);
  } finally {
    pending.resolve(success);
  }
});

it('保存和两个文件的延迟通知只推送一次变更，不使保存后的新计划失效', async () => {
  const { app, list, post, previewTask } = setup();
  const response = await app.request(`${origin}/api/events`, {
    headers: { Host: host, 'Sec-Fetch-Site': 'same-origin' },
  });
  const reader = response.body!.getReader();
  async function next() {
    return JSON.parse(new TextDecoder().decode((await reader.read()).value).slice('data:'.length));
  }
  try {
    expect(await next()).toEqual({ job: null });
    const notify = vi.mocked(watchInputs).mock.lastCall![1];
    const body = { change, revision: (await list()).revision };
    expect((await post('hosts/save', body)).status).toBe(200);
    const operation = await previewTask();
    notify();
    notify();
    expect((await post('run', { id: operation.id })).status).toBe(202);
    expect(await next()).toEqual({ changed: true });
    expect(await next()).toMatchObject({ job: { id: operation.id } });
  } finally {
    await reader.cancel();
  }
});
