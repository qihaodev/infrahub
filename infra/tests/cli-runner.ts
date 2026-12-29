import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { ANSIBLE_ROOT, INFRA_ROOT } from '../src/paths.ts';

type StubCall = {
  playbook: string;
  service?: string;
  hosts: string[];
  inventory: string;
  askBecomePass: boolean;
  sshArgs?: string;
};

export async function runCli(
  args: string[],
  config?: string,
  options: { sshConfig?: string; env?: Record<string, string> } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'infrahub-test-'));
  try {
    const log = join(dir, 'ansible.log');
    const path = join(dir, 'infra.yml');
    const sshPath = join(dir, 'ssh_config');
    if (options.sshConfig !== undefined) await writeFile(sshPath, options.sshConfig);
    await symlink(
      join(import.meta.dirname, 'stub-ansible-playbook.ts'),
      join(dir, 'ansible-playbook'),
    );
    await writeFile(log, '');
    if (config !== undefined) await writeFile(path, config);

    const cli = join(INFRA_ROOT, 'cli/index.ts');
    const result = spawnSync(process.execPath, [cli, ...args, '--config', path], {
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        // Keep CLI fixtures independent of local OpenSSH configuration and Match exec hooks.
        ANSIBLE_REMOTE_USER: 'deploy',
        ...options.env,
        TMPDIR: dir,
        PATH: `${dir}:${process.env.PATH}`,
        INFRAHUB_STUB_LOG: log,
      },
    });
    if (result.error) throw result.error;
    const calls = (await readFile(log, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const call = JSON.parse(line) as StubCall;
        call.playbook = relative(ANSIBLE_ROOT, call.playbook);
        return call;
      });
    return {
      exitCode: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls,
      sshPath,
      leftoverInventories: calls.map((call) => call.inventory).filter(existsSync),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
