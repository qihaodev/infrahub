import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { parseCatalog, planDownloads, publishDownload, verifyArchive } from '../src/backup.ts';
import { parseRequest } from '../cli/request.ts';
import { planCommand } from '../src/workflow/plan.ts';

it('pulls a snapshot from an explicit old alias without loading config', async () => {
  const args = ['backup-pull', '-s', 'xray', '-t', 'retired', '--output', 'local.gz', '--snapshot'];
  const req = parseRequest([...args, 'example-id']);
  if (req.kind !== 'run') throw new Error('expected run');
  const plan = await planCommand(req.command, '/nonexistent/infra.yml');
  expect(plan.steps[0]).toMatchObject({
    playbook: 'backup/pull.yml',
    targets: ['retired'],
    vars: { infrahub_service: 'xray', infrahub_snapshot: 'example-id' },
  });
  expect(() => parseRequest([...args, '../escape'])).toThrow('Invalid snapshot ID');
});

it('defaults to all snapshots of one explicit instance', async () => {
  const args = ['backup-pull', '-s', 'xray', '-t', 'retired'];
  const req = parseRequest(args);
  if (req.kind !== 'run') throw new Error('expected run');
  const plan = await planCommand(req.command, '/nonexistent/infra.yml');
  expect(plan.steps[0]?.vars).toEqual({ infrahub_service: 'xray' });
  expect(plan.steps[0]?.download?.directory).toMatch(/\/infra\/\.backups\/xray\/retired$/);
  expect(() => parseRequest([...args, '--output', 'file'])).toThrow(/requires --snapshot/);
});

it('rejects an empty remote catalog, missing requested snapshots and unsafe paths', () => {
  expect(() => parseCatalog('[]')).toThrow(/No remote snapshots/);
  expect(() => parseCatalog('[]', 'missing')).toThrow(/Missing snapshot/);
  const unsafe = { id: '../escape', size: 3, digest: 'a'.repeat(64) };
  expect(() => parseCatalog(JSON.stringify([unsafe]))).toThrow('Invalid backup catalog entry');
});

it('skips only verified local pairs and leaves missing snapshots pending', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pull-test-'));
  try {
    const snapshots = ['first', 'second'].map((id) => ({
      id,
      size: 3,
      digest: createHash('sha256').update('one').digest('hex'),
    }));
    const pending = await planDownloads(snapshots, dir);
    expect(pending.map((item) => item.id)).toEqual(['first', 'second']);
    const source = join(dir, 'source');
    await writeFile(source, 'one');
    await writeFile(source + '.sha256', snapshots[0]!.digest);
    await publishDownload(source, pending[0]!.output, snapshots[0]!.digest);
    expect(await planDownloads(snapshots, dir)).toEqual([pending[1]]);
    await writeFile(pending[0]!.output, 'two');
    await expect(planDownloads(snapshots, dir)).rejects.toThrow(/Checksum mismatch/);
    await rm(pending[0]!.output);
    await expect(planDownloads(snapshots, dir)).rejects.toThrow(/Conflicting local backup/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('publishes a private verified pair without replacing previous downloads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'archive-test-'));
  try {
    const source = join(dir, 'source');
    const output = join(dir, 'downloads', 'renamed.gz');
    await writeFile(source, 'fixture');
    const digest = createHash('sha256').update('fixture').digest('hex');
    await writeFile(source + '.sha256', digest + '  backup.tar.gz\n');
    const catalogDigest = createHash('sha256').update('original').digest('hex');
    await expect(publishDownload(source, output, catalogDigest)).rejects.toThrow(
      /Remote snapshot changed/,
    );
    await expect(stat(join(dir, 'downloads'))).rejects.toMatchObject({ code: 'ENOENT' });
    await publishDownload(source, output, digest);
    expect(await verifyArchive(output)).toBe(digest);
    expect(await readFile(output + '.sha256', 'utf8')).toBe(`${digest}  renamed.gz\n`);
    expect((await stat(output)).mode & 0o777).toBe(0o600);
    await expect(publishDownload(source, output, digest)).rejects.toThrow();
    await writeFile(source, 'corrupted');
    const snapshot = join(dir, '20260201T235959Z-aaaaaaaaaaaa');
    const failedOutput = join(snapshot, 'backup.tar.gz');
    await expect(publishDownload(source, failedOutput, digest)).rejects.toThrow(
      /Checksum mismatch/,
    );
    await expect(stat(failedOutput)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(snapshot)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
