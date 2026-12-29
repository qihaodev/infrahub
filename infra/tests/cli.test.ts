import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as infra from '@infrahub/infra';
import { afterEach, beforeEach, expect, it, type TestContext, vi } from 'vitest';
import { openHostRun } from '../src/ansible.ts';
import { main } from '../cli/index.ts';
import { contracts } from '../src/services/registry.ts';
import { defineService } from '../src/services/contract.ts';

vi.mock('../src/ansible.ts', () => ({ openHostRun: vi.fn() }));

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(openHostRun).mockReset();
});

it('--help 输出用法并成功退出', async () => {
  expect(await main(['--help'])).toBe(0);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Usage: infra'));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('bootstrap [--target'));
  expect(openHostRun).not.toHaveBeenCalled();
});

it('缺少命令时向 stderr 输出错误和用法', async () => {
  expect(await main([])).toBe(2);
  expect(console.error).toHaveBeenCalledWith('Missing command');
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Usage: infra'));
  expect(openHostRun).not.toHaveBeenCalled();
});

it('非交互恢复必须在连接前显式给出来源', async () => {
  vi.spyOn(process, 'stdin', 'get').mockReturnValue({ isTTY: false } as typeof process.stdin);
  expect(await main(['restore', '-s', 'demo', '-t', 'vps1'])).toBe(2);
  expect(console.error).toHaveBeenCalledWith(
    'Non-interactive restore requires --file or --snapshot',
  );
  expect(openHostRun).not.toHaveBeenCalled();
});

it('缺少部署声明时提示从示例初始化，不执行示例', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'infrahub-cli-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  expect(await main(['deploy', '--config', join(dir, 'production.yml')])).toBe(2);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('infra/.examples/infra.yml'));
  expect(openHostRun).not.toHaveBeenCalled();
});

it('ssh_config 链接失效时不回退到默认 SSH 环境', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'infrahub-cli-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await symlink('missing', join(dir, 'ssh_config'));
  expect(
    await main(['backup-pull', '-s', 'xray', '-t', 'old', '--config', join(dir, 'production.yml')]),
  ).toBe(2);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('ssh_config'));
  expect(openHostRun).not.toHaveBeenCalled();
});

it('缺少部署入口时在连接前退出并指出缺失文件', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'infrahub-cli-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'infra.yml');
  vi.spyOn(contracts, 'get').mockReturnValue(
    defineService({ description: '测试服务', config: {} }),
  );
  await writeFile(config, 'services: {app: {use: missing-service}}\ntargets: {vps1: [app]}');
  expect(await main(['deploy', '--config', config])).toBe(2);
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining('infra/ansible/services/missing-service/deploy.yml does not exist'),
  );
  expect(openHostRun).not.toHaveBeenCalled();
});

it.for([
  ['app: {use: missing}', 'unknown implementation missing'],
  ['app: {use: 3x-ui, config: {panel_port: 443}}', 'panel_port and proxy_port must be different'],
  ['3x-ui: {use: 3x-ui, config: {port: 123}}', 'unknown field port'],
  ['3x-ui: {use: 3x-ui, config: {panel_port: "443"}}', 'panel_port must be integer'],
  ['3x-ui: {use: 3x-ui, config: {panel_port: 443}}', 'panel_port and proxy_port must be different'],
  ['3x-ui: {use: 3x-ui, config: {proxy_port: 0}}', 'proxy_port must be >= 1'],
  ['3x-ui: {use: 3x-ui, config: {proxy_port: 65536}}', 'proxy_port must be <= 65535'],
])(
  'check 在连接前拒绝不符合服务契约的声明：%s',
  async ([definition, message], { onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'infrahub-cli-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const config = join(dir, 'infra.yml');
    await writeFile(
      config,
      `services: {${definition}}\ntargets: {one: [${definition.split(':')[0]}]}`,
    );
    expect(await main(['check', '--config', config])).toBe(2);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(openHostRun).not.toHaveBeenCalled();
  },
);

it('未选中的服务发生端口冲突时也必须在连接前拒绝整份声明', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'infrahub-cli-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'infra.yml');
  await writeFile(
    config,
    `services:
  panel: {use: pasarguard-panel}
  a: {use: 3x-ui}
  b: {use: 3x-ui}
targets: {one: [panel], two: [a, b]}`,
  );
  expect(await main(['deploy', '-s', 'panel', '--config', config])).toBe(2);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('two: port 2053 conflicts'));
  expect(openHostRun).not.toHaveBeenCalled();
});

async function temporaryConfig({ onTestFinished }: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'infrahub-cli-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'infra.yml');
  await writeFile(config, 'services: {}\ntargets: {one: [], vps3: []}');
  return config;
}

it('工作区保存中断时按配置错误退出，不启动执行器', async (context) => {
  const config = await temporaryConfig(context);
  await mkdir(join(config, '..', '.infrahub-edit'));
  expect(await main(['check', '--config', config])).toBe(2);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('.infrahub-edit'));
  expect(openHostRun).not.toHaveBeenCalled();
});

it.for(['ok', 'failed'] as const)('恢复结果显示保留目录：%s', async (status, context) => {
  const config = await temporaryConfig(context);
  const retainedPath = '/srv/demo.retained';
  vi.spyOn(infra, 'run').mockResolvedValue({
    status,
    archives: [],
    rows: [
      {
        host: 'one',
        service: 'demo',
        operation: 'restore',
        status,
        retainedPath,
      },
    ],
  });
  const code = await main([
    'restore',
    '-s',
    'demo',
    '-t',
    'one',
    '--file',
    'demo.tar.gz',
    '--config',
    config,
  ]);
  expect(code).toBe(status === 'ok' ? 0 : 1);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining(retainedPath));
  if (status === 'failed') {
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('current and retained directories'),
    );
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('--target <alias>'));
  }
});

it('执行器异常时释放本次运行环境', async (context) => {
  const config = await temporaryConfig(context);
  const close = vi.fn(async () => {});
  vi.mocked(openHostRun).mockResolvedValue({
    async runStage() {
      throw new Error('runner failure');
    },
    close,
  });
  expect(await main(['bootstrap', '-t', 'one', '--config', config])).toBe(1);
  expect(console.error).toHaveBeenCalledWith('runner failure');
  expect(close).toHaveBeenCalledOnce();
});

it('准备失败时报告失败阶段并提示按主机重试', async (context) => {
  const config = await temporaryConfig(context);
  vi.mocked(openHostRun).mockResolvedValue({
    async runStage({ playbook }, hosts) {
      const failed = playbook === 'host/docker.yml';
      return {
        hosts,
        exitCode: failed ? 1 : 0,
        results: failed ? new Map() : new Map([['vps3', { host: 'vps3' }]]),
      };
    },
    async close() {},
  });
  expect(await main(['bootstrap', '-t', 'vps3', '--config', config])).toBe(1);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('FAILED   bootstrap'));
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--target <alias>'));
});
