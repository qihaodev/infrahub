import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { parseRequest } from '../cli/request.ts';
import { planCommand } from '../src/workflow/plan.ts';

vi.mock('../src/services/registry.ts', async () => {
  const { defineService } = await import('../src/services/contract.ts');
  const { Type } = await import('typebox');
  return {
    contracts: new Map([
      [
        'server',
        defineService({
          description: '测试服务端',
          config: { port: Type.Optional(Type.Integer()) },
        }),
      ],
      [
        'client',
        defineService({ description: '测试客户端', config: {}, dependencies: { api: 'server' } }),
      ],
    ]),
  };
});

const directory = await mkdtemp(join(tmpdir(), 'infrahub-plan-'));
afterAll(() => rm(directory, { recursive: true, force: true }));
vi.mock('../src/paths.ts', () => ({
  get INFRA_ROOT() {
    return directory;
  },
  get ANSIBLE_ROOT() {
    return join(directory, 'ansible');
  },
}));

beforeAll(async () => {
  await writeFile(
    join(directory, 'infra.yml'),
    `services:
  api: {use: server, config: {port: 8000}}
  web: {use: server, config: {port: 9000}}
  unused: {use: server}
targets:
  vps1: [api]
  idle: []
  vps2: [api, web]
  vps3: [web]
`,
  );
  const dir = join(directory, 'ansible', 'services', 'server');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'deploy.yml'), '---\n[]\n');
});

function planFor(...args: string[]) {
  const request = parseRequest(args);
  if (request.kind !== 'run') throw new Error('Expected a command');
  return planCommand(request.command, request.config ?? join(directory, 'infra.yml'));
}

it('check 默认预检所有声明的主机，包括空主机', async () => {
  const plan = await planFor('check');
  expect(plan.preflight).toEqual({
    operation: 'check',
    playbook: 'host/check.yml',
    targets: ['vps1', 'idle', 'vps2', 'vps3'],
  });
  expect(plan.steps).toEqual([]);
});

it('check 可单独选择空主机，按服务筛选时仅预检匹配主机', async () => {
  expect((await planFor('check', '-t', 'idle')).preflight?.targets).toEqual(['idle']);
  expect((await planFor('check', '-s', 'api')).preflight?.targets).toEqual(['vps1', 'vps2']);
  await expect(planFor('check', '-s', 'api', '-t', 'idle')).rejects.toThrow(
    'api does not declare host idle',
  );
});

it('bootstrap 默认预检并准备所有声明的主机，包括空主机', async () => {
  const plan = await planFor('bootstrap');
  const targets = ['vps1', 'idle', 'vps2', 'vps3'];
  expect(plan.preflight?.targets).toEqual(targets);
  expect(plan.steps).toMatchObject([{ operation: 'bootstrap', targets }]);
});

it('部署计划拒绝未声明的服务和主机', async () => {
  await expect(planFor('deploy', '-s', 'db')).rejects.toThrow('Undeclared service db');
  await expect(planFor('deploy', '--service', 'api', '--target', 'vps9')).rejects.toThrow(
    'does not declare host vps9',
  );
});

it('缺少提供方就绪检查入口时拒绝依赖部署', async () => {
  const client = join(directory, 'ansible', 'services', 'client');
  await mkdir(client);
  await writeFile(join(client, 'deploy.yml'), '---\n[]\n');
  const config = join(directory, 'dependencies.yml');
  await writeFile(
    config,
    `services:
  api: {use: server}
  web: {use: client}
targets: {one: [api], two: [{web: {api: api@one}}]}`,
  );
  await expect(planFor('deploy', '-s', 'web', '--config', config)).rejects.toThrow(
    'infra/ansible/services/server/ready.yml does not exist',
  );
});

it('指定本机备份仍需检查恢复入口', async () => {
  await expect(
    planFor('restore', '-s', 'api', '-t', 'vps1', '--file', 'backup.tar.gz'),
  ).rejects.toThrow('infra/ansible/services/server/restore.yml does not exist');
});

it('部署统一预检和准备，每个服务只部署到自己的目标', async () => {
  const plan = await planFor('deploy');
  const targets = ['vps1', 'vps2', 'vps3'];
  expect(plan.preflight).toEqual({ operation: 'check', playbook: 'host/check.yml', targets });
  expect(plan.steps).toEqual([
    { operation: 'bootstrap', playbook: 'host/docker.yml', targets },
    {
      operation: 'deploy',
      playbook: 'services/server/deploy.yml',
      targets: ['vps1', 'vps2'],
      vars: { infrahub_service: 'api', infrahub_config: { port: 8000 } },
    },
    {
      operation: 'deploy',
      playbook: 'services/server/deploy.yml',
      targets: ['vps2', 'vps3'],
      vars: { infrahub_service: 'web', infrahub_config: { port: 9000 } },
    },
  ]);
});
