import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ConfigError,
  getServices,
  loadConfig,
  parseConfig,
  preview,
  run,
  serializeConfig,
  validateConfig,
  type Command,
  type RunEvent,
} from '@infrahub/infra';
import { openHostRun } from '../src/ansible.ts';

vi.mock('../src/ansible.ts', () => ({ openHostRun: vi.fn() }));
const text = `services:
  control: {use: pasarguard-panel}
  edge: {use: pasarguard-node}
targets: {one: [control], two: [{edge: {panel: control@one}}]}`;
const instance = { service: 'edge', target: 'two' };
const deploy: Command = { kind: 'deploy', filters: instance };
const restore: Command = { kind: 'restore', instance, replace: false, source: { kind: 'select' } };
let dir: string;
let config: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'infra-api-'));
  config = join(dir, 'infra.yml');
  await writeFile(config, text);
});
afterEach(async () => {
  vi.mocked(openHostRun).mockReset();
  await rm(dir, { recursive: true, force: true });
});

it('可编辑声明与生效值、服务元数据互相隔离', async () => {
  const declaration = await loadConfig(config);
  const result = validateConfig(declaration);
  if (!result.valid) throw new ConfigError(result.issues);
  expect(result.value.services.control?.config).toHaveProperty('panel_port');
  expect(declaration.services.control).not.toHaveProperty('config');
  expect(parseConfig(serializeConfig(declaration))).toEqual(declaration);
  const service = getServices().find((s) => s.use === 'pasarguard-node')!;
  expect(service.dependencies).toEqual({ panel: 'pasarguard-panel' });
  expect(getServices().find((s) => s.use === service.use)?.config).not.toBe(service.config);
});

it('返回可定位的配置问题而不回显输入值', () => {
  const invalid = parseConfig(
    text.replace(
      'use: pasarguard-panel',
      'use: pasarguard-panel, config: {panel_port: secret-value}',
    ),
  );
  const result = validateConfig(invalid);
  expect(result).toMatchObject({
    valid: false,
    issues: [{ path: ['services', 'control', 'config', 'panel_port'] }],
  });
  expect(JSON.stringify(result)).not.toContain('secret-value');
  expect(() => serializeConfig(invalid)).toThrow(ConfigError);
});

it.each([
  { field: 'panel_port', value: () => 1 },
  { field: 'owner_username', value: 'infrahub' },
])('不可克隆的值和业务校验错误都定位至 $field', ({ field, value }) => {
  const declaration = parseConfig(text);
  declaration.services.control!.config = { [field]: value };
  expect(validateConfig(declaration)).toMatchObject({
    valid: false,
    issues: [{ path: ['services', 'control', 'config', field] }],
  });
});

it('本地预览不执行，提供方不扩大目标范围', async () => {
  const summary = await preview(deploy, config);
  expect(summary.targets).toEqual(['two']);
  expect(summary.phases.map((p) => [p.operation, p.service, p.targets])).toEqual([
    ['check', undefined, ['two']],
    ['dependency-check', 'control', ['one']],
    ['bootstrap', undefined, ['two']],
    ['deploy', 'edge', ['two']],
  ]);
  expect(JSON.stringify(summary)).not.toMatch(/\.yml|infrahub_|panel_port/);
  expect(openHostRun).not.toHaveBeenCalled();
});

it.each<Command>([
  { kind: 'check', filters: {} },
  { kind: 'bootstrap' },
  { kind: 'deploy', filters: {} },
])('空工作区拒绝 $kind 且不连接主机', async (command) => {
  await writeFile(config, 'services: {}\ntargets: {}');
  await expect(run(command, { config })).rejects.toThrow('No hosts declared in targets');
  expect(openHostRun).not.toHaveBeenCalled();
});

it('部署范围没有实例时不连接主机，也不回退到其他主机', async () => {
  const declaration = parseConfig(text);
  declaration.targets.idle = [];
  await writeFile(config, serializeConfig(declaration));
  await expect(run({ kind: 'deploy', filters: { target: 'idle' } }, { config })).rejects.toThrow(
    'Host idle has no service instances',
  );
  await writeFile(config, 'services: {}\ntargets: {idle: []}');
  await expect(run({ kind: 'deploy', filters: {} }, { config })).rejects.toThrow(
    'No service instances to deploy',
  );
  expect(openHostRun).not.toHaveBeenCalled();
});

it('库入口独立拒绝非法别名、路径、扩大操作范围的拼写错误及非布尔覆盖授权', async () => {
  for (const command of [
    { kind: 'bootstrap', target: 'bad alias' },
    { kind: 'backup-pull', instance, snapshot: '../escape' },
    { kind: 'backup-pull', instance, output: 'x' },
    { kind: 'deploy', filters: { targt: 'one' } },
    { ...restore, source: { kind: 'snapshot', id: 'valid' }, replace: 'false' },
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await expect(run(command as Command, { config })).rejects.toThrow(ConfigError);
  }
  expect(openHostRun).not.toHaveBeenCalled();
});

it('拒绝克隆后会变成全量部署的筛选条件', async () => {
  class Filter {
    get target() {
      return 'one';
    }
  }
  const hidden = Object.defineProperty({}, 'target', { value: 'one' });
  for (const filters of [new Filter(), hidden, new Map([['target', 'one']])]) {
    // eslint-disable-next-line no-await-in-loop
    await expect(preview({ kind: 'deploy', filters }, config)).rejects.toThrow(ConfigError);
  }
});

async function archive(path: string, valid: boolean) {
  await writeFile(path, valid ? 'data' : 'corrupt');
  await writeFile(path + '.sha256', createHash('sha256').update('data').digest('hex'));
}

it('含符号链接与 .. 的路径必须校验实际传输的归档', async () => {
  await mkdir(join(dir, 'real/sub'), { recursive: true });
  await symlink(join(dir, 'real/sub'), join(dir, 'link'));
  await archive(join(dir, 'real/a.gz'), true);
  await archive(join(dir, 'a.gz'), false);
  await expect(
    preview({ ...restore, source: { kind: 'file', path: `${dir}/link/../a.gz` } }, config),
  ).rejects.toThrow('Checksum mismatch');
});

it('直接执行时默认不接管终端，事件不能改写目标或泄漏执行变量', async () => {
  const events: RunEvent[] = [];
  const close = vi.fn(async () => {});
  vi.mocked(openHostRun).mockResolvedValue({
    close,
    async runStage(_stage, hosts) {
      return {
        hosts,
        exitCode: 0,
        results: new Map(hosts.map((host) => [host, { host }])),
      };
    },
  });
  const result = await run(deploy, {
    config,
    onEvent(event) {
      events.push(event);
      if (event.type === 'planned') Object.assign(event.preview.targets, { 0: 'other' });
    },
  });
  expect(openHostRun).toHaveBeenCalledWith(expect.objectContaining({ stdio: 'ignore' }));
  expect(events.map((e) => e.type)).toEqual([
    'planned',
    ...Array.from({ length: 4 }, () => ['started', 'finished']).flat(),
  ]);
  expect(result.status).toBe('ok');
  expect(result.rows.at(-1)).toMatchObject({ host: 'two', operation: 'deploy', service: 'edge' });
  expect(JSON.stringify({ events, result })).not.toMatch(/\.yml|infrahub_|panel_port/);
  expect(close).toHaveBeenCalledOnce();
});

it('执行中断时标记失败阶段，保留已完成的逐机结果并停止后续操作', async () => {
  const events: RunEvent[] = [];
  vi.mocked(openHostRun).mockResolvedValue({
    async close() {},
    async runStage(stage, hosts) {
      if (stage.operation !== 'check') throw new Error('invalid host result');
      return { hosts, exitCode: 0, results: new Map(hosts.map((host) => [host, { host }])) };
    },
  });
  await expect(run(deploy, { config, onEvent: (event) => events.push(event) })).rejects.toThrow(
    'invalid host result',
  );
  expect(events.slice(-2)).toMatchObject([
    { type: 'finished', status: 'failed', phase: { operation: 'dependency-check' } },
    { type: 'interrupted', rows: [{ operation: 'check', host: 'two', status: 'ok' }] },
  ]);
});

it.each([true, false])('选档后校验归档，只恢复有效文件：%s', async (valid) => {
  const file = join(dir, 'a.gz');
  await archive(file, valid);
  const stages: string[] = [];
  const close = vi.fn(async () => {});
  vi.mocked(openHostRun).mockResolvedValue({
    close,
    async runStage(stage, hosts) {
      stages.push(stage.operation);
      if (stage.operation === 'restore') expect(stage.vars?.infrahub_file).toBe(file);
      return {
        hosts,
        exitCode: 0,
        results: new Map(hosts.map((host) => [host, { host }])),
      };
    },
  });
  const pending = run(restore, { config, selectFile: async () => file });
  if (valid) {
    const result = await pending;
    expect(result.status).toBe('ok');
    expect(result.rows.map((r) => r.operation)).toEqual(['restore-check', 'restore']);
  } else await expect(pending).rejects.toThrow('Checksum mismatch');
  expect(stages).toEqual(valid ? ['restore-check', 'restore'] : ['restore-check']);
  expect(close).toHaveBeenCalledOnce();
});

it.each([true, false])('恢复只在检查通过后选择来源，取消或失败均不写入：%s', async (ok) => {
  const close = vi.fn(async () => {});
  const selectFile = vi.fn(async () => undefined);
  vi.mocked(openHostRun).mockResolvedValue({
    close,
    async runStage(stage, hosts) {
      expect(stage.operation).toBe('restore-check');
      return {
        hosts,
        exitCode: ok ? 0 : 1,
        results: new Map(hosts.map((host) => [host, { host }])),
      };
    },
  });
  const result = await run(restore, { config, selectFile });
  expect(result.status).toBe(ok ? 'cancelled' : 'failed');
  expect(selectFile).toHaveBeenCalledTimes(ok ? 1 : 0);
  expect(result.rows).toMatchObject([
    { operation: 'restore-check', status: ok ? 'ok' : 'failed' },
    { operation: 'restore', status: 'not-run', reason: ok ? 'cancelled' : 'preflight' },
  ]);
  expect(close).toHaveBeenCalledOnce();
});
