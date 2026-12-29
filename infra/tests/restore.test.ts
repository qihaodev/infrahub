import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseRequest } from '../cli/request.ts';
import { verifiedArchivePath } from '../src/backup.ts';
import { listLocalBackups } from '../src/local-backups.ts';
import { restoreChoice } from '../cli/restore-menu.ts';
import { planCommand } from '../src/workflow/plan.ts';

it('sorts complete local pairs by snapshot time, ignoring staging and incomplete copies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restore-menu-'));
  try {
    expect(await listLocalBackups(join(dir, 'missing'))).toEqual([]);
    const digest = createHash('sha256').update('test').digest('hex');
    await Promise.all(
      ['20260201T235959Z-aaaaaaaaaaaa', '20260101T000000Z-bbbbbbbbbbbb', '.infra-fetch-temp'].map(
        async (id) => {
          await mkdir(join(dir, id));
          await writeFile(join(dir, id, 'backup.tar.gz'), 'test');
          await writeFile(join(dir, id, 'backup.tar.gz.sha256'), digest);
        },
      ),
    );
    const empty = join(dir, '20260301T000000Z-cccccccccccc');
    const partial = join(dir, '20260401T000000Z-dddddddddddd');
    const linked = join(dir, '20260501T000000Z-eeeeeeeeeeee');
    await Promise.all([empty, partial, linked].map((path) => mkdir(path)));
    const archive = join(partial, 'backup.tar.gz');
    await writeFile(archive, 'test');
    await symlink(archive, join(linked, 'backup.tar.gz'));
    await writeFile(join(linked, 'backup.tar.gz.sha256'), digest);

    const choices = await listLocalBackups(dir);
    expect(choices.map((c) => [c.time, c.bytes])).toEqual([
      ['2026-02-01 23:59:59 UTC', 4],
      ['2026-01-01 00:00:00 UTC', 4],
    ]);
    await expect(verifiedArchivePath(archive)).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(choices[0]!.path, 'corrupt');
    await expect(verifiedArchivePath(choices[0]!.path)).rejects.toThrow(/Checksum mismatch/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('defaults to latest only on confirmation and never substitutes an invalid selection', () => {
  expect(restoreChoice('', 2)).toBe(0);
  expect(restoreChoice('2', 2)).toBe(1);
  expect(restoreChoice('q', 1)).toBe('cancel');
  for (const input of ['3', '0', '1.5', '-1', 'custom'])
    expect(restoreChoice(input, 2)).toBe('invalid');
});

it('checks the selected target before the menu and only authorizes replacement explicitly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restore-plan-'));
  try {
    const config = join(dir, 'infra.yml');
    await writeFile(
      config,
      'services: {xray: {use: 3x-ui, config: {panel_port: 8080}}}\ntargets: {test-vm: [xray]}\n',
    );
    await Promise.all(
      [false, true].map(async (replace) => {
        const request = parseRequest([
          'restore',
          '-s',
          'xray',
          '-t',
          'test-vm',
          ...(replace ? ['--replace'] : []),
        ]);
        if (request.kind !== 'run') throw new Error('expected run');
        const plan = await planCommand(request.command, config);
        expect(plan.preflight?.playbook).toBe('services/3x-ui/restore-check.yml');
        expect(plan.preflight?.targets).toEqual(['test-vm']);
        const expectedVars = {
          infrahub_service: 'xray',
          infrahub_config: { panel_port: 8080, proxy_port: 443 },
          ...(replace && { infrahub_replace: 'true' }),
        };
        expect(plan.preflight?.vars).toEqual(expectedVars);
        expect(plan.steps[0]?.vars).toEqual(expectedVars);
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
