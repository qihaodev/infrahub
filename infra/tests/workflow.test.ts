import { expect, it } from 'vitest';
import { execute } from '../src/workflow/execute.ts';
import type { Plan } from '../src/workflow/plan.ts';

const targets = ['a', 'b'];
const plan: Plan = {
  targets,
  preflight: { operation: 'check', playbook: 'probe.yml', targets },
  steps: [
    { operation: 'bootstrap', playbook: 'prepare.yml', targets },
    { operation: 'deploy', playbook: 'apply.yml', targets },
  ],
};

it('预检进程异常即停止，即使已有每台主机的结果文件', async () => {
  const rows = await execute(plan, async ({ playbook }, hosts) => {
    expect(playbook).toBe('probe.yml');
    return {
      hosts,
      exitCode: 1,
      results: new Map(hosts.map((host) => [host, { host }])),
    };
  });
  expect(rows.map((row) => row.status)).toEqual([
    'failed',
    'failed',
    'not-run',
    'not-run',
    'not-run',
    'not-run',
  ]);
});

it('预检进程成功但缺少一台主机的结果时，阻止所有主机写入', async () => {
  const rows = await execute(plan, async ({ playbook }, hosts) => {
    expect(playbook).toBe('probe.yml');
    return { hosts, exitCode: 0, results: new Map([['a', { host: 'a' }]]) };
  });
  expect(rows.map((row) => row.status)).toEqual([
    'ok',
    'failed',
    'not-run',
    'not-run',
    'not-run',
    'not-run',
  ]);
});

it('预检后的部分失败只阻止失败目标继续', async () => {
  const rows = await execute(plan, async ({ playbook }, hosts) => {
    if (playbook === 'apply.yml') expect(hosts).toEqual(['b']);
    const partial = playbook === 'prepare.yml';
    const completed = partial ? ['b'] : hosts;
    return {
      hosts,
      exitCode: partial ? 1 : 0,
      results: new Map(completed.map((host) => [host, { host }])),
    };
  });
  expect(rows.map((row) => row.status)).toEqual(['ok', 'ok', 'failed', 'ok', 'not-run', 'ok']);
});
