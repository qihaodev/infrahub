import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run, type RunEvent } from '@infrahub/infra';

const instance = { service: 'app', target: 'one' };
let dir: string;
let config: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'infra-backup-'));
  config = join(dir, 'infra.yml');
  await writeFile(config, 'services: {app: {use: 3x-ui}}\ntargets: {one: [app]}');
  await symlink(
    join(import.meta.dirname, 'stub-ansible-playbook.ts'),
    join(dir, 'ansible-playbook'),
  );
  vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
  vi.stubEnv('ANSIBLE_REMOTE_USER', 'deploy');
  vi.stubEnv('INFRAHUB_STUB_LOG', join(dir, 'log'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it('返回非敏感备份元数据，恢复失败仍可定位旧实例', async () => {
  const backup = await run({ kind: 'backup', instance }, { config });
  expect(backup.rows.at(-1)?.result?.backup).toEqual({
    id: 'first',
    path: '/remote/first/backup.tar.gz',
  });
  vi.stubEnv('INFRAHUB_STUB_SKIP_HOST', 'one');
  vi.stubEnv('INFRAHUB_STUB_SKIP_PLAY', '/restore.yml');
  const restore = await run(
    { kind: 'restore', instance, source: { kind: 'snapshot', id: 'first' }, replace: true },
    { config },
  );
  expect(restore.status).toBe('failed');
  expect(restore.rows.at(-1)).toMatchObject({
    operation: 'restore',
    status: 'failed',
    retainedPath: '/previous/project',
  });
});

it('目录查询后切换 SSH 来源，拒绝启动传输并结束失败阶段', async () => {
  const output = join(dir, 'local.tar.gz');
  const events: RunEvent[] = [];
  await expect(
    run(
      { kind: 'backup-pull', instance, snapshot: 'first', output },
      {
        config,
        onEvent(event) {
          events.push(event);
          if (event.type === 'download')
            writeFileSync(join(dir, 'ssh_config'), 'Host one\n  HostName other.invalid\n');
        },
      },
    ),
  ).rejects.toThrow(/SSH configuration/);
  expect(await readFile(join(dir, 'log'), 'utf8')).not.toContain('pull.yml');
  expect(events.at(-1)).toMatchObject({ type: 'finished', status: 'failed' });
});

it('首次下载校验并发布归档，再次拉取不传输也不重复报告', async () => {
  const output = join(dir, 'local.tar.gz');
  const command = { kind: 'backup-pull', instance, snapshot: 'first', output } as const;
  const events: RunEvent[] = [];
  const options = { config, onEvent: (event: RunEvent) => events.push(event) };
  expect(await run(command, options)).toMatchObject({ status: 'ok', archives: [output] });
  expect(await readFile(output, 'utf8')).toBe('test archive');
  expect(await run(command, options)).toMatchObject({ status: 'ok', archives: [] });
  expect(events.filter((e) => e.type === 'catalog')).toEqual([
    { type: 'catalog', total: 1, pending: 1 },
    { type: 'catalog', total: 1, pending: 0 },
  ]);
  expect(events.filter((e) => e.type === 'download')).toMatchObject([
    { bytes: 12, directory: dir },
  ]);
  expect(events.filter((e) => e.type === 'verified')).toEqual([{ type: 'verified', path: output }]);
  expect((await readFile(join(dir, 'log'), 'utf8')).match(/pull\.yml/g)).toHaveLength(1);
});
