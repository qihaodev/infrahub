import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import {
  listHosts,
  listWorkspaceHistory,
  previewWorkspaceRestore,
  restoreWorkspace,
  saveHostChange,
  WorkspaceEditError,
} from '@infrahub/infra';

const original = '# comment\r\nservices: {}\r\ntargets: {one: []}\r\n';
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-history-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'infra.yml');
  const ssh = join(dir, 'ssh_config');
  const history = join(dir, '.infrahub-history');
  writeFileSync(config, original);
  function add(alias: string) {
    saveHostChange(
      { kind: 'add', alias, connection: { hostname: `${alias}.example.org` } },
      listHosts(config).revision,
      config,
    );
  }
  return { config, ssh, history, add };
}

it('恢复误删的最新声明和 SSH，保持原始文本，并允许回到首次创建 SSH 文件前', () => {
  const { config, ssh, history, add } = workspace();
  add('two');
  const yaml = readFileSync(config, 'utf8');
  const hosts = readFileSync(ssh, 'utf8');
  expect(statSync(history).mode & 0o777).toBe(0o700);
  for (const file of readdirSync(history))
    expect(statSync(join(history, file)).mode & 0o777).toBe(0o600);
  rmSync(config);
  rmSync(ssh);
  const { revision, versions } = listWorkspaceHistory(config);
  expect(versions).toHaveLength(2);
  const change = { id: versions[0]!.id };
  expect(previewWorkspaceRestore(change, revision, config)).toMatchObject({
    declaration: 'create',
    ssh: 'create',
  });
  expect(existsSync(config)).toBe(false);
  restoreWorkspace(change, revision, config);
  expect(readFileSync(config, 'utf8')).toBe(yaml);
  expect(readFileSync(ssh, 'utf8')).toBe(hosts);
  restoreWorkspace({ id: versions[1]!.id }, listWorkspaceHistory(config).revision, config);
  expect(readFileSync(config, 'utf8')).toBe(original);
  expect(existsSync(ssh)).toBe(false);
  const restored = listWorkspaceHistory(config);
  expect(restored.versions).toHaveLength(2);
  expect(restored.versions[0]?.current).toBe(true);
});

it.each(['无效', '缺失'])('声明%s时回退到无 SSH 的版本，仍可单独找回手工修改的 SSH', (state) => {
  const { config, ssh, add } = workspace();
  add('two');
  const earlier = listWorkspaceHistory(config).versions[1]!;
  const manual = 'Host two\n    HostName manual.example.org\n';
  writeFileSync(ssh, manual);
  if (state === '缺失') rmSync(config);
  else writeFileSync(config, 'targets: [');

  restoreWorkspace({ id: earlier.id }, listWorkspaceHistory(config).revision, config);
  expect(readFileSync(config, 'utf8')).toBe(original);
  expect(existsSync(ssh)).toBe(false);

  const { revision, versions } = listWorkspaceHistory(config);
  const saved = versions.find((version) => version.sshOnly);
  expect(saved).toMatchObject({ summary: null, sshOnly: true });
  expect(saved?.unavailable).not.toBe(true);
  const change = { id: saved!.id };
  expect(previewWorkspaceRestore(change, revision, config)).toMatchObject({
    declaration: 'keep',
    ssh: 'create',
  });
  restoreWorkspace(change, revision, config);
  expect(readFileSync(config, 'utf8')).toBe(original);
  expect(readFileSync(ssh, 'utf8')).toBe(manual);
});

it('拒绝跨声明、过期及损坏的版本，且无法写入安全历史时不保存', () => {
  const { config, ssh, history, add } = workspace();
  symlinkSync('other', history);
  expect(() => add('two')).toThrow(WorkspaceEditError);
  expect(readFileSync(config, 'utf8')).toBe(original);
  expect(existsSync(ssh)).toBe(false);
  rmSync(history);
  add('two');
  const { revision, versions } = listWorkspaceHistory(config);
  const id = versions[1]!.id;
  const other = join(config, '..', 'other.yml');
  writeFileSync(other, original);
  expect(() => restoreWorkspace({ id }, listWorkspaceHistory(other).revision, other)).toThrow(
    WorkspaceEditError,
  );
  previewWorkspaceRestore({ id }, revision, config);
  writeFileSync(ssh, 'Host changed\n');
  expect(() => restoreWorkspace({ id }, revision, config)).toThrow(
    expect.objectContaining({ kind: 'conflict' }),
  );
  const current = listWorkspaceHistory(config);
  writeFileSync(
    join(
      history,
      readdirSync(history).find((file) => file.endsWith(`${id}.json`))!,
    ),
    '{}',
  );
  expect(() => restoreWorkspace({ id }, current.revision, config)).toThrow(WorkspaceEditError);
  expect(readFileSync(ssh, 'utf8')).toBe('Host changed\n');
  expect(listWorkspaceHistory(config).versions[1]).toMatchObject({ unavailable: true });
});

it('按声明保留最近十个版本，不清理其他文件', () => {
  const { config, history, add } = workspace();
  add('first');
  writeFileSync(join(history, 'note'), 'keep');
  for (let i = 0; i < 11; i++) add(`test${i}`);
  const { versions } = listWorkspaceHistory(config);
  expect(versions).toHaveLength(10);
  expect(versions[0]).toMatchObject({ current: true, summary: { hosts: 13 } });
  expect(versions.at(-1)).toMatchObject({ summary: { hosts: 4 } });
  expect(readFileSync(join(history, 'note'), 'utf8')).toBe('keep');
});
