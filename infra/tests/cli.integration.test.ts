import { expect, it } from 'vitest';
import { runCli } from './cli-runner.ts';

const config = `services:
  3x-ui: {use: 3x-ui}
targets:
  vps1: [3x-ui]
  vps2: [3x-ui]
  vps3: [3x-ui]
`;

it('同机可按逻辑名称选择不同端口的 3x-ui 实例', async () => {
  const run = await runCli(
    ['deploy', '-s', 'personal'],
    `services:
  xray: {use: 3x-ui}
  personal: {use: 3x-ui, config: {panel_port: 2054, proxy_port: 8443}}
targets: {one: [xray, personal]}`,
  );
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.stdout).toContain('personal@one');
  expect(run.stdout).not.toContain('xray@one');
});

it('单独部署 3x-ui 不会启动同机 PasarGuard', async () => {
  const run = await runCli(
    ['deploy', '-s', '3x-ui'],
    `services:
  3x-ui: {use: 3x-ui}
  panel: {use: pasarguard-panel}
targets: {vps1: [panel, 3x-ui]}`,
  );
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls.map((call) => call.playbook)).toEqual([
    'host/check.yml',
    'host/docker.yml',
    'services/3x-ui/deploy.yml',
  ]);
});

it('check 只预检指定目标，报告待准备项并清理 inventory', async () => {
  const run = await runCli(['check', '-s', '3x-ui', '--target', 'vps2'], config);
  expect(run.exitCode).toBe(0);
  expect(run.calls).toMatchObject([{ playbook: 'host/check.yml', hosts: ['vps2'] }]);
  expect(run.calls[0]?.sshArgs).toBeUndefined();
  expect(run.stdout).toContain('CHECK SUMMARY');
  expect(run.stdout).toContain('✓ vps2  Preflight passed. Run bootstrap: Docker, Compose.');
  expect(run.leftoverInventories).toEqual([]);
});

it('bootstrap 指定别名时不读配置，向 Ansible 传递 sudo 选项并报告最终状态', async () => {
  const run = await runCli(['bootstrap', '-t', 'vps3', '--with-sudo-password'], undefined, {
    sshConfig: 'Host vps3\n    HostName 192.0.2.3\n',
  });
  const sshArgs = `-F '${run.sshPath}'`;
  expect(run.exitCode).toBe(0);
  expect(run.stderr).toBe('');
  expect(run.calls).toMatchObject([
    { playbook: 'host/check.yml', hosts: ['vps3'], askBecomePass: true, sshArgs },
    { playbook: 'host/docker.yml', hosts: ['vps3'], askBecomePass: true, sshArgs },
  ]);
  expect(run.stdout).toContain('✓ vps3  Host ready. Changes applied.');
  expect(run.stdout).not.toContain('Run bootstrap:');
});

it('bootstrap 缺少一台主机的预检结果时不写任何机器，并以失败状态退出', async () => {
  const run = await runCli(['bootstrap'], config, { env: { INFRAHUB_STUB_SKIP_HOST: 'vps3' } });
  expect(run.exitCode).toBe(1);
  expect(run.calls).toMatchObject([
    { playbook: 'host/check.yml', hosts: ['vps1', 'vps2', 'vps3'] },
  ]);
  expect(run.stdout).toContain('✗ vps3  Failed\n      FAILED   check');
  expect(run.stdout).toContain('NOT RUN  bootstrap');
  expect(run.stderr).toContain('--target <alias>');
  expect(run.leftoverInventories).toEqual([]);
});
