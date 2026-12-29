import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, run, type RunEvent } from '@infrahub/infra';
import { expect, it, onTestFinished, vi } from 'vitest';

const command = { kind: 'check', filters: {} } as const;

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'infra-output-'));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  const config = join(dir, 'infra.yml');
  await writeFile(config, 'services: {web: {use: cliproxyapi}}\ntargets: {one: [web]}');
  await writeFile(
    join(dir, 'ansible-playbook'),
    `#!/bin/sh
printf 'prompts: %s %s\\n' "$ANSIBLE_ASK_PASS" "$ANSIBLE_BECOME_ASK_PASS"
printf 'TASK [预检主机]\\n'
printf 'fatal: 模拟连接失败\\n' >&2
exit 4
`,
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', dir);
  return config;
}

it('预检失败时回传两个输出流，阶段结束后不再追加，也不混入结构化结果', async () => {
  const config = await setup();
  const events: RunEvent[] = [];
  const output = { stdout: '', stderr: '' };
  let atFinish: typeof output | undefined;
  const result = await run(command, {
    config,
    onOutput(chunk, source) {
      output[source] += chunk;
    },
    onEvent(event) {
      events.push(event);
      if (event.type === 'finished') atFinish = { ...output };
    },
  });
  expect(result.status).toBe('failed');
  expect(output.stdout).toContain('TASK [预检主机]\n');
  expect(output.stderr).toContain('fatal: 模拟连接失败\n');
  expect(atFinish).toEqual(output);
  expect(JSON.stringify({ result, events })).not.toMatch(/TASK|fatal/);
});

it('非交互运行未提供 SSH 密码时也禁用登录和提权密码提示', async () => {
  const config = await setup();
  vi.stubEnv('ANSIBLE_ASK_PASS', 'true');
  vi.stubEnv('ANSIBLE_BECOME_ASK_PASS', 'true');
  let stdout = '';
  await run(command, {
    config,
    onOutput(chunk, source) {
      if (source === 'stdout') stdout += chunk;
    },
  });
  expect(stdout).toContain('prompts: false false\n');
});

it('输出回调异常通过 run 报告，不能从子进程事件中抛出', async () => {
  const config = await setup();
  await expect(
    run(command, {
      config,
      onOutput() {
        throw new Error('consumer failed');
      },
    }),
  ).rejects.toThrow('Ansible output callback failed');
});

it('交互终端和非交互输出捕获互斥', async () => {
  const config = await setup();
  await expect(run(command, { config, stdio: 'inherit', onOutput: vi.fn() })).rejects.toThrow(
    ConfigError,
  );
});
