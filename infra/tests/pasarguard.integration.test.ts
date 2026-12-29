import { expect, it } from 'vitest';
import { runCli } from './cli-runner.ts';

const config = `services:
  edge: {use: pasarguard-node}
  control: {use: pasarguard-panel}
  separate: {use: pasarguard-panel, config: {panel_port: 8001}}
targets:
  one: [{edge: {panel: control@one}}, control, separate]
  two: [{edge: {panel: control@one}}]
`;
const panel = 'services/pasarguard-panel/deploy.yml';
const node = 'services/pasarguard-node/deploy.yml';

it('Node 改用其他宿主管理端口后仍禁止对外发布容器管理端口', async () => {
  const unsafe = config.replace(
    'use: pasarguard-node',
    'use: pasarguard-node, config: {service_port: 62051, proxy_port: 62050}',
  );
  const run = await runCli(['deploy'], unsafe);
  expect(run.exitCode).toBe(2);
  expect(run.stderr).toContain('proxy_port 62050');
  expect(run.calls).toEqual([]);
});

it('部署先完成 Panel，再为同机和跨机 Node 注册', async () => {
  const run = await runCli(['deploy'], config);
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls.slice(2)).toMatchObject([
    { playbook: panel, hosts: ['one'] },
    { playbook: node, hosts: ['one', 'two'] },
    { playbook: panel, hosts: ['one'] },
  ]);
  expect(run.stdout).toContain('edge@two');
});

it('同一 Node 定义按主机分别绑定 Panel，筛选后只检查对应实例', async () => {
  const split = `services:
  edge: {use: pasarguard-node}
  control: {use: pasarguard-panel}
targets:
  one: [{edge: {panel: control@three}}]
  two: [{edge: {panel: control@four}}]
  three: [control]
  four: [control]`;
  const run = await runCli(['deploy', '-s', 'edge'], split);
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls.slice(-2)).toMatchObject([
    { playbook: node, hosts: ['one'], providers: ['three'] },
    { playbook: node, hosts: ['two'], providers: ['four'] },
  ]);
  const selected = await runCli(['deploy', '-s', 'edge', '-t', 'two'], split);
  expect(selected.exitCode, selected.stderr).toBe(0);
  expect(selected.calls.map((call) => call.hosts)).toEqual([['two'], ['four'], ['two'], ['two']]);
});

it('只部署 Node 时检查外部 Panel，委派主机不进入执行范围', async () => {
  const run = await runCli(['deploy', '-t', 'two'], config);
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls).toMatchObject([
    { playbook: 'host/check.yml', hosts: ['two'] },
    { playbook: 'services/pasarguard-panel/ready.yml', hosts: ['one'] },
    { playbook: 'host/docker.yml', hosts: ['two'] },
    { playbook: node, hosts: ['two'], providers: ['one'] },
  ]);
  expect(run.leftoverInventories).toEqual([]);
});

it('外部依赖未就绪时不执行任何写入阶段', async () => {
  const run = await runCli(['deploy', '-t', 'two'], config, {
    env: { INFRAHUB_STUB_SKIP_HOST: 'one' },
  });
  expect(run.exitCode).toBe(1);
  expect(run.calls).toHaveLength(2);
  expect(run.stdout).toContain('NOT RUN  edge@two');
});

it('Panel 失败阻塞其所有消费者，不跳过独立实例', async () => {
  const run = await runCli(['deploy'], config, {
    env: {
      INFRAHUB_STUB_SKIP_HOST: 'one',
      INFRAHUB_STUB_SKIP_PLAY: panel,
      INFRAHUB_STUB_SKIP_SERVICE: 'control',
    },
  });
  expect(run.exitCode).toBe(1);
  expect(run.calls.slice(2)).toMatchObject([
    { playbook: panel, service: 'control' },
    { playbook: panel, service: 'separate' },
  ]);
  expect(run.stdout).not.toContain('FAILED   separate@one');
  expect(run.stdout).toContain('NOT RUN  edge@one');
  expect(run.stdout).toContain('NOT RUN  edge@two');
});
