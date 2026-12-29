import { hash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listBackups,
  preview as previewCommand,
  run,
  type Instance,
  type RunOptions,
  type RunResult,
} from '@infrahub/infra';
import { expect, it, onTestFinished, vi } from 'vitest';
import { outputLimit, type Action, type Review } from '../src/shared/operations.ts';
import { createApp } from '../src/server/app.ts';

vi.mock('@infrahub/infra', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@infrahub/infra')>()),
  listBackups: vi.fn(),
  run: vi.fn(),
}));

const host = 'localhost:4317';
const origin = `http://${host}`;
const headers = { Host: host, Origin: origin, 'X-InfraHub': 'console' };
const declaration = `services:
  monitor: {use: beszel-hub, config: {owner_email: owner@example.org, app_port: 8090}}
  sensor: {use: beszel-agent}
targets:
  one: [monitor, {sensor: {hub: monitor@one}}]
  two: [{sensor: {hub: monitor@one}}]
`;
const deploy: Action = { kind: 'deploy', filters: { service: 'sensor', target: 'two' } };
const check: Action = { kind: 'check', filters: {} };
const success: RunResult = { status: 'ok', rows: [], archives: [] };

function setup() {
  vi.mocked(run).mockReset().mockResolvedValue(success);
  vi.mocked(listBackups).mockReset().mockResolvedValue([]);
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-console-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'inventory.yml');
  writeFileSync(config, declaration);
  const app = createApp({ config, port: 4317 });

  function post(
    path: 'preview' | 'run',
    body: unknown,
    requestHeaders: Record<string, string> = headers,
  ) {
    return app.request(`${origin}/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...requestHeaders },
      body: JSON.stringify(body),
    });
  }

  async function preview(command: Action): Promise<Review> {
    const response = await post('preview', command);
    expect(response.status).toBe(200);
    return response.json();
  }

  function events(site?: string) {
    return app.request(`${origin}/api/events`, {
      headers: site ? { Host: host, 'Sec-Fetch-Site': site } : { Host: host },
    });
  }

  async function firstSnapshot() {
    const response = await events('same-origin');
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const { value } = await reader.read();
    await reader.cancel();
    return JSON.parse(new TextDecoder().decode(value).slice('data:'.length));
  }

  function output(
    id: string,
    requestHeaders: Record<string, string> = { Host: host, 'X-InfraHub': 'console' },
  ) {
    return app.request(`${origin}/api/output/${id}`, { headers: requestHeaders });
  }

  return {
    dir,
    backups: (query: Instance) =>
      app.request(`${origin}/api/backups?${new URLSearchParams(query)}`, { headers }),
    post,
    preview,
    events,
    firstSnapshot,
    output,
    config,
    sshConfig: join(dir, 'ssh_config'),
  };
}

it('预览只检查范围外的依赖，确认后仅执行一次原定部署', async () => {
  const { post, preview, config } = setup();
  const before = Date.now();
  const review = await preview(deploy);
  expect(review.expires).toBeGreaterThanOrEqual(before + 5 * 60_000);
  expect(review.expires).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
  expect(review).toEqual({
    id: expect.stringMatching(/\S/),
    expires: expect.any(Number),
    command: deploy,
    plan: {
      targets: ['two'],
      phases: [
        { operation: 'check', targets: ['two'] },
        { operation: 'dependency-check', service: 'monitor', targets: ['one'] },
        { operation: 'bootstrap', targets: ['two'] },
        { operation: 'deploy', service: 'sensor', targets: ['two'] },
      ],
    },
  });
  expect(run).not.toHaveBeenCalled();

  const confirmation = { id: review.id };
  expect((await post('run', confirmation)).status).toBe(202);
  expect((await post('run', confirmation)).status).toBe(409);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(deploy, expect.objectContaining({ config }));
});

it('到达五分钟有效期边界时拒绝执行，不依赖文件通知', async () => {
  const { post, preview } = setup();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  onTestFinished(() => {
    now.mockRestore();
  });
  const { id, expires } = await preview(check);
  now.mockReturnValue(expires);
  expect((await post('run', { id })).status).toBe(409);
  expect(run).not.toHaveBeenCalled();
});

it.each<[Action, string[]]>([
  [{ kind: 'bootstrap', target: 'two' }, ['two']],
  [{ kind: 'bootstrap' }, ['one', 'two']],
])('初始化仅检查并准备选定主机，确认后执行原命令：%j', async (command, targets) => {
  const { post, preview, config } = setup();
  const review = await preview(command);
  expect(review.command).toStrictEqual(command);
  expect(review.plan).toEqual({
    targets,
    phases: [
      { operation: 'check', targets },
      { operation: 'bootstrap', targets },
    ],
  });
  expect(run).not.toHaveBeenCalled();

  expect((await post('run', { id: review.id })).status).toBe(202);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(command, expect.objectContaining({ config }));
});

it('初始化预览拒绝未声明的主机', async () => {
  const { post } = setup();
  const response = await post('preview', { kind: 'bootstrap', target: 'three' });
  expect(response.status).toBe(422);
  expect(run).not.toHaveBeenCalled();
});

const instance = { service: 'sensor', target: 'two' };
const localSnapshot = { id: '20250102T030405Z-012345abcdef', time: '2025-01-02 03:04:05 UTC' };
const restore = {
  kind: 'restore',
  instance,
  source: { kind: 'local', id: localSnapshot.id, instance },
  replace: true,
} as const;

function setupBackups() {
  const api = setup();
  const directory = join(api.dir, localSnapshot.id);
  mkdirSync(directory);
  const path = join(directory, 'backup.tar.gz');
  function writeArchive(content: string) {
    writeFileSync(path, content);
    writeFileSync(`${path}.sha256`, `${hash('sha256', content)}  backup.tar.gz\n`);
  }
  writeArchive('first');
  vi.mocked(listBackups).mockResolvedValue([{ ...localSnapshot, path, bytes: 5 }]);
  return { ...api, path, writeArchive };
}

it.each(['backup', 'backup-pull'] as const)('%s 只对指定实例执行', async (kind) => {
  const { preview, post, config } = setup();
  const command = { kind, instance };
  const review = await preview(command);
  expect(review.command).toEqual(command);
  expect(review.plan).toEqual({
    targets: ['two'],
    phases: [{ operation: kind, service: 'sensor', targets: ['two'] }],
  });
  expect(run).not.toHaveBeenCalled();
  expect((await post('run', { id: review.id })).status).toBe(202);
  expect(run).toHaveBeenCalledWith(command, expect.objectContaining({ config }));
});

it('列表和恢复计划不暴露本地路径，确认时按实例解析快照并允许依赖主机密码', async () => {
  const { backups, preview, post, path, config } = setupBackups();
  const response = await backups(instance);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([{ ...localSnapshot, bytes: 5 }]);
  expect(listBackups).toHaveBeenCalledWith(instance);
  vi.mocked(listBackups).mockClear();

  const review = await preview(restore);
  expect(listBackups).toHaveBeenCalledWith(instance);
  expect(review).toEqual({
    id: expect.any(String),
    expires: expect.any(Number),
    command: restore,
    dependencies: ['monitor@one'],
    plan: {
      targets: ['two'],
      phases: [{ operation: 'restore', service: 'sensor', targets: ['two'] }],
    },
  });
  expect(run).not.toHaveBeenCalled();
  const sshPassword = { hosts: ['one'], password: 'mockSecret' };
  expect((await post('run', { id: review.id, sshPassword })).status).toBe(202);
  expect(run).toHaveBeenCalledWith(
    { ...restore, source: { kind: 'file', path } },
    expect.objectContaining({ config, sshPassword }),
  );
});

it('跨主机改名恢复按来源查找快照，按目标确定依赖、SSH 范围和执行实例', async () => {
  const { preview, post, path, config } = setupBackups();
  writeFileSync(
    config,
    `services:
  monitor: {use: beszel-hub, config: {owner_email: owner@example.org, app_port: 8090}}
  sensor: {use: beszel-agent}
  legacy: {use: beszel-agent}
targets:
  one: [monitor]
  two: [{sensor: {hub: monitor@one}}]
  three: [monitor, {legacy: {hub: monitor@three}}]
`,
  );
  const source = { ...restore.source, instance: { service: 'legacy', target: 'three' } };
  vi.mocked(listBackups).mockImplementation(async ({ service, target }) =>
    service === 'legacy' && target === 'three' ? [{ ...localSnapshot, path, bytes: 5 }] : [],
  );
  const command = { ...restore, source, replace: false };
  const review = await preview(command);
  expect(review.command).toEqual(command);
  expect(review.dependencies).toEqual(['monitor@one']);
  expect(review.plan).toEqual({
    targets: ['two'],
    phases: [{ operation: 'restore', service: 'sensor', targets: ['two'] }],
  });
  expect(listBackups).toHaveBeenCalledWith(source.instance);
  expect(listBackups).not.toHaveBeenCalledWith(instance);
  const sshPassword = { hosts: ['three'], password: 'mockSecret' };
  expect([400, 409]).toContain((await post('run', { id: review.id, sshPassword })).status);
  expect(run).not.toHaveBeenCalled();

  // The confirmed plan pins the source file; execution must use that exact path.
  const { id } = await preview(command);
  const targetPassword = { hosts: ['two', 'one'], password: 'mockSecret' };
  expect((await post('run', { id, sshPassword: targetPassword })).status).toBe(202);
  expect(run).toHaveBeenCalledWith(
    { ...command, source: { kind: 'file', path } },
    expect.objectContaining({ config, sshPassword: targetPassword }),
  );
});

it('同一快照的归档和校验文件一起替换后拒绝确认', async () => {
  const { preview, post, writeArchive } = setupBackups();
  const { id } = await preview(restore);
  writeArchive('other');
  expect((await post('run', { id })).status).toBe(409);
  expect(run).not.toHaveBeenCalled();
});

const boundHub = { service: 'monitor', target: 'one' };
const unboundHub = { service: 'monitor', target: 'two' };

it('主机和服务均已声明但未绑定时拒绝列出或拉取备份', async () => {
  const { backups, post } = setupBackups();
  expect([400, 422]).toContain((await backups(unboundHub)).status);
  const response = await post('preview', { kind: 'backup-pull', instance: unboundHub });
  expect([400, 422]).toContain(response.status);
  expect(listBackups).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it.each([
  [unboundHub, boundHub],
  [boundHub, unboundHub],
  [boundHub, instance],
])('拒绝来源或目标未绑定、use 不同的恢复：%j → %j', async (from, to) => {
  const { post } = setupBackups();
  const source = { ...restore.source, instance: from };
  const response = await post('preview', { ...restore, instance: to, source });
  expect([400, 422]).toContain(response.status);
  expect(run).not.toHaveBeenCalled();
});

it.each([
  { source: { ...restore.source, kind: 'snapshot' } },
  { source: { ...restore.source, id: `../${localSnapshot.id}` } },
  { source: { ...restore.source, id: '20250102T030405Z-012345abcdee' } },
  { source: { ...restore.source, path: 'custom.tar.gz' } },
  { source: { ...restore.source, instance: { ...instance, path: 'custom.tar.gz' } } },
  { source: { kind: 'local', id: localSnapshot.id } },
  { replace: undefined },
  { replace: 'false' },
  { instance: { ...instance, use: 'beszel-agent' } },
  { path: 'custom.tar.gz' },
])('拒绝无效恢复参数、非来源列表中的快照或额外字段：%j', async (fields) => {
  const { post } = setupBackups();
  expect([400, 422]).toContain((await post('preview', { ...restore, ...fields })).status);
  expect(run).not.toHaveBeenCalled();
});

it('即使归档校验有效也拒绝客户端直接指定恢复文件', async () => {
  const { post, path } = setupBackups();
  const response = await post('preview', { ...restore, source: { kind: 'file', path } });
  expect([400, 422]).toContain(response.status);
  expect(run).not.toHaveBeenCalled();
});

it('仅为依赖主机原样传递 SSH 密码，响应、任务快照和日志均不泄露密码', async () => {
  const { post, preview, firstSnapshot, output } = setup();
  const { id } = await preview(deploy);
  const prefix = '  mockLeft$&';
  const suffix = `"'\\mockRight!  `;
  const sshPassword = { hosts: ['one'], password: prefix + suffix };
  const secret = /mockLeft|mockRight/;
  const pending = Promise.withResolvers<RunResult>();
  let emit!: NonNullable<RunOptions['onOutput']>;
  vi.mocked(run).mockImplementationOnce((_, options) => {
    emit = options!.onOutput!;
    emit(`PLAY [one]\n${sshPassword.password}\n${prefix}`, 'stdout');
    emit('WARNING\n', 'stderr');
    return pending.promise;
  });

  let log: Response;
  try {
    const response = await post('run', { id, sshPassword });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ id });
    expect(run).toHaveBeenCalledWith(deploy, expect.objectContaining({ sshPassword }));
    expect(JSON.stringify(await firstSnapshot())).not.toMatch(secret);
    log = await output(id);
    emit(`${suffix}\nok: [one]\n`, 'stdout');
  } finally {
    pending.resolve(success);
  }
  const text = await log.text();
  expect(text).toContain('PLAY [one]');
  expect(text).toContain('WARNING');
  expect(text).toContain('ok: [one]');
  expect(text).not.toMatch(secret);
  const snapshot = await firstSnapshot();
  expect(snapshot.job.status).toBe('ok');
  expect(JSON.stringify(snapshot)).not.toMatch(secret);
});

it.each([
  { hosts: ['one', 'two'], password: 'mockSecret' },
  { hosts: [], password: 'mockSecret' },
  { hosts: ['one'], password: '' },
  { hosts: ['one'], password: 'mockSecret\nline' },
  { hosts: ['one'], password: 'mockSecret\rline' },
  { hosts: ['one'], password: 'mockSecret', extra: true },
])('拒绝预览范围外的主机或无效 SSH 密码参数：%j', async (sshPassword) => {
  const { post, preview } = setup();
  const { id } = await preview({ kind: 'check', filters: { target: 'one' } });
  const response = await post('run', { id, sshPassword });
  expect([400, 409]).toContain(response.status);
  expect(await response.text()).not.toContain('mockSecret');
  expect(run).not.toHaveBeenCalled();
});

it.each<[string, Record<string, string>]>([
  ['缺少 Origin', { Host: host, 'X-InfraHub': 'console' }],
  ['同端口的不同回环来源', { ...headers, Origin: 'http://127.0.0.1:4317' }],
  ['不同端口', { ...headers, Origin: 'http://localhost:4318' }],
  ['错误 Host', { ...headers, Host: 'other.example:4317' }],
  ['缺少 X-InfraHub', { Host: host, Origin: origin }],
  ['错误 X-InfraHub', { ...headers, 'X-InfraHub': 'other' }],
])('预览和确认均拒绝%s的请求', async (_, requestHeaders) => {
  const { post, preview } = setup();
  const { id } = await preview(check);
  expect((await post('preview', deploy, requestHeaders)).status).toBe(403);
  expect((await post('run', { id }, requestHeaders)).status).toBe(403);
  expect(run).not.toHaveBeenCalled();
});

it.each([
  { kind: 'backup', instance, extra: true },
  { kind: 'backup-pull', instance, snapshot: localSnapshot.id },
  { kind: 'backup-pull', instance, snapshot: localSnapshot.id, output: 'custom.tar.gz' },
  { kind: 'bootstrap', filters: { service: 'monitor' } },
  { kind: 'deploy', filters: { targte: 'two' } },
  { kind: 'check', filters: {}, service: 'sensor' },
])('拒绝未授权的操作或可能扩大范围的错误字段：%j', async (command) => {
  const { post } = setup();
  expect([400, 422]).toContain((await post('preview', command)).status);
  expect(run).not.toHaveBeenCalled();
});

it('确认必须匹配预览 ID，不能附带替换命令', async () => {
  const { post, preview } = setup();
  const first = await preview(check);
  expect([400, 409]).toContain((await post('run', { id: `${first.id}-other` })).status);
  const { id } = await preview(check);
  expect([400, 409]).toContain((await post('run', { id, command: deploy })).status);
  expect(run).not.toHaveBeenCalled();
});

it.each([
  ['部署目标变化', declaration.replace('two:', 'three:')],
  ['仅修改同一范围内的端口', declaration.replace('8090', '9090')],
])('%s后立即确认也拒绝执行', async (_, changed) => {
  const { post, preview, config } = setup();
  const { id } = await preview({ kind: 'deploy', filters: {} });
  writeFileSync(config, changed);
  expect((await post('run', { id })).status).toBe(409);
  expect(run).not.toHaveBeenCalled();
});

it.each(['新增', '删除'])('%s相邻 ssh_config 后立即确认也拒绝执行', async (change) => {
  const { post, preview, sshConfig } = setup();
  if (change === '删除') writeFileSync(sshConfig, 'Host one\n');
  const { id } = await preview(check);
  if (change === '删除') rmSync(sshConfig);
  else writeFileSync(sshConfig, 'Host one\n');
  expect((await post('run', { id })).status).toBe(409);
  expect(run).not.toHaveBeenCalled();
});

it.each([undefined, 'same-site', 'cross-site'])('事件流拒绝来源 %s', async (site) => {
  const { events } = setup();
  expect((await events(site)).status).toBe(403);
});

it('同范围配置变化时 planned 同步阻止主机会话，重连仅见安全失败快照', async () => {
  const { post, preview, firstSnapshot, config } = setup();

  expect(await firstSnapshot()).toEqual({ job: null });
  const command: Action = { kind: 'deploy', filters: {} };
  const review = await preview(command);
  // Use the original API shape: the HTTP response omits optional fields set to undefined.
  const plan = await previewCommand(command, config);
  const openSession = vi.fn();
  vi.mocked(run).mockImplementationOnce(async (_, options) => {
    writeFileSync(config, declaration.replace('8090', '9090'));
    options?.onEvent?.({ type: 'planned', preview: plan });
    openSession();
    return success;
  });

  expect((await post('run', { id: review.id })).status).toBe(202);
  expect(openSession).not.toHaveBeenCalled();
  expect(await firstSnapshot()).toEqual({
    job: {
      ...review,
      status: 'failed',
      started: expect.any(Number),
      ended: expect.any(Number),
      events: [],
      rows: [],
      error: '声明、执行计划或 SSH 配置已变更或不可用。请刷新声明并重新预览。',
    },
  });
});

it('planned 后修改声明不影响执行，ssh_config 变化则阻止下一阶段启动', async () => {
  const { post, preview, firstSnapshot, config, sshConfig } = setup();
  const review = await preview(deploy);
  const plan = await previewCommand(deploy, config);
  const first = plan.phases[0]!;
  const startNext = vi.fn();
  vi.mocked(run).mockImplementationOnce(async (_, options) => {
    const emit = options!.onEvent!;
    emit({ type: 'planned', preview: plan });
    writeFileSync(config, declaration.replace('8090', '9090'));
    emit({ type: 'started', phase: first });
    emit({ type: 'finished', phase: first, status: 'ok' });
    writeFileSync(sshConfig, 'Host one\n');
    emit({ type: 'started', phase: plan.phases[1]! });
    startNext();
    return success;
  });

  expect((await post('run', { id: review.id })).status).toBe(202);
  expect(startNext).not.toHaveBeenCalled();
  const { job } = await firstSnapshot();
  expect(job.status).toBe('failed');
  expect(job.error).toMatch(/SSH 配置.*已执行阶段不会回滚/);
  expect(job.events).toMatchObject([
    { event: { type: 'started', phase: review.plan.phases[0] } },
    { event: { type: 'finished', phase: review.plan.phases[0], status: 'ok' } },
  ]);
});

it('原始日志一次回放历史，执行期间实时追加，结束时关闭流', async () => {
  const { post, preview, output } = setup();
  const { id } = await preview(check);
  const pending = Promise.withResolvers<RunResult>();
  let emit!: (chunk: string) => void;
  vi.mocked(run).mockImplementationOnce((_, options) => {
    emit = (chunk) => options!.onOutput!(chunk, 'stdout');
    emit('PLAY ');
    emit('[one]\n');
    return pending.promise;
  });
  expect((await post('run', { id })).status).toBe(202);
  const response = await output(id);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  try {
    expect(response.headers.get('Content-Type')).toMatch(/^text\/plain\b/);
    expect(response.headers.has('X-InfraHub-Truncated')).toBe(false);
    expect(decoder.decode((await reader.read()).value)).toBe('PLAY [one]\n');
    emit('ok: [one]');
    expect(decoder.decode((await reader.read()).value)).toBe('ok: [one]');
  } finally {
    pending.resolve(success);
  }
  expect((await reader.read()).done).toBe(true);
});

it('失败后只保留原始日志尾部，事件快照不含原始内容', async () => {
  const { post, preview, output, firstSnapshot } = setup();
  const { id } = await preview(check);
  const log = '测'.repeat(outputLimit) + 'fatal: [one]\n';
  vi.mocked(run).mockImplementationOnce(async (_, options) => {
    options?.onOutput?.(log, 'stderr');
    throw new Error('Ansible failed');
  });
  await post('run', { id });
  const response = await output(id);
  expect(response.headers.get('X-InfraHub-Truncated')).toBe('1');
  expect(await response.text()).toBe(log.slice(-outputLimit));
  const snapshot = await firstSnapshot();
  expect(snapshot.job.status).toBe('failed');
  expect(JSON.stringify(snapshot)).not.toContain('fatal: [one]');
});

it('原始日志校验 Host 和 X-InfraHub，新任务不继承旧日志且旧地址失效', async () => {
  const { post, preview, output } = setup();
  const { id } = await preview(check);
  vi.mocked(run).mockImplementationOnce(async (_, options) => {
    options?.onOutput?.('previous', 'stdout');
    return success;
  });
  await post('run', { id });
  expect((await output(id, { ...headers, Host: 'other.example:4317' })).status).toBe(403);
  expect((await output(id, { Host: host })).status).toBe(403);
  expect((await output(id, { ...headers, 'X-InfraHub': 'other' })).status).toBe(403);
  expect(await (await output(id)).text()).toBe('previous');

  const next = await preview(check);
  await post('run', { id: next.id });
  expect((await output(id)).status).toBe(404);
  const response = await output(next.id);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('');
});

it('并发确认只接受一次，执行期间拒绝新预览', async () => {
  const { post, preview } = setup();
  const { id } = await preview(check);
  const pending = Promise.withResolvers<RunResult>();
  vi.mocked(run).mockReturnValueOnce(pending.promise);
  try {
    const responses = await Promise.all([post('run', { id }), post('run', { id })]);
    expect(responses.map((response) => response.status).toSorted()).toEqual([202, 409]);
    expect((await post('preview', deploy)).status).toBe(409);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    pending.resolve(success);
  }
});
