import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  WorkspaceEditError,
  initializeWorkspace,
  listHosts,
  listWorkspaceHistory,
  parseConfig,
  preview,
  previewHostChange,
  restoreWorkspace,
  saveHostChange,
  type HostChange,
} from '@infrahub/infra';
import { expect, it, onTestFinished, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    renameSync: vi.fn(fs.renameSync),
    unlinkSync: vi.fn(fs.unlinkSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});

const declaration = '# workspace\nservices: {}\ntargets: {old: []}\n';
const existing = 'Host old\n    HostName old.example\n    User ops\n';
const add: HostChange = {
  kind: 'add',
  alias: 'web',
  connection: { hostname: 'web.example', port: 2222 },
};
function workspace(sshText?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-hosts-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'infra.yml');
  const ssh = join(dir, 'ssh_config');
  const staging = join(dir, '.infrahub-edit');
  writeFileSync(config, declaration);
  if (sshText !== undefined) writeFileSync(ssh, sshText);
  const { revision } = listHosts(config);
  return { config, ssh, staging, history: join(dir, '.infrahub-history'), revision };
}

it('添加、编辑和移除仅变更必要文件，保留其他配置和私有权限', () => {
  const { config, ssh, staging, revision } = workspace();
  expect(previewHostChange(add, revision, config)).toMatchObject({
    createsSshConfig: true,
    ssh: 'create',
  });
  expect(existsSync(ssh)).toBe(false);
  saveHostChange(add, revision, config);
  expect(statSync(ssh).mode & 0o777).toBe(0o600);
  const before = statSync(config).ino;
  saveHostChange(
    { kind: 'edit', alias: 'web', connection: { hostname: 'new.example' } },
    listHosts(config).revision,
    config,
  );
  expect(statSync(config).ino).toBe(before);
  expect(readFileSync(ssh, 'utf8')).toContain('HostName new.example');
  saveHostChange({ kind: 'remove', alias: 'web' }, listHosts(config).revision, config);
  const removed = readFileSync(config, 'utf8');
  expect(parseConfig(removed)).toEqual(parseConfig(declaration));
  expect(removed).toContain('# workspace');
  expect(readFileSync(ssh, 'utf8')).toBe('');
  expect(existsSync(staging)).toBe(false);
});

it('别名复用不写 SSH 文件，绑定实例后拒绝移除', () => {
  const { config, ssh, revision } = workspace(existing);
  const before = statSync(ssh).ino;
  saveHostChange({ kind: 'add', alias: 'alias' }, revision, config);
  expect(statSync(ssh).ino).toBe(before);
  writeFileSync(config, 'services: {web: {use: 3x-ui}}\ntargets: {old: [web]}\n');
  const remove = () =>
    saveHostChange({ kind: 'remove', alias: 'old' }, listHosts(config).revision, config);
  expect(remove).toThrow(/实例/);
  expect(readFileSync(ssh, 'utf8')).toBe(existing);
});

it('SSH 文件变化或被链接替换后不覆盖配置', () => {
  const { config, ssh, revision } = workspace();
  writeFileSync(ssh, existing);
  expect(() => saveHostChange(add, revision, config)).toThrow(
    expect.objectContaining({ kind: 'conflict' }),
  );
  rmSync(ssh);
  symlinkSync(config, ssh);
  expect(() => saveHostChange(add, revision, config)).toThrow(WorkspaceEditError);
  expect(readFileSync(config, 'utf8')).toBe(declaration);
});

it.each([undefined, existing])('第二个文件发布失败时回滚 SSH 变更 %#', async (original) => {
  const { config, ssh, staging, revision } = workspace(original);
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(renameSync).mockImplementation((from, to) => {
    if (to === config) throw new Error('simulated failure');
    fs.renameSync(from, to);
  });
  onTestFinished(() => {
    vi.mocked(renameSync).mockImplementation(fs.renameSync);
  });
  expect(() => saveHostChange(add, revision, config)).toThrow(/保存失败/);
  expect(readFileSync(config, 'utf8')).toBe(declaration);
  expect(existsSync(ssh) ? readFileSync(ssh, 'utf8') : undefined).toBe(original);
  expect(existsSync(staging)).toBe(false);
});

it.each(['声明', '历史'])('恢复时删除 SSH 后发布%s失败，回滚两文件并清理现场', async (target) => {
  const { config, ssh, staging, history, revision } = workspace();
  saveHostChange(add, revision, config);
  const yaml = readFileSync(config, 'utf8');
  const hosts = readFileSync(ssh, 'utf8');
  const files = readdirSync(history).toSorted();
  const current = listWorkspaceHistory(config);
  const change = { id: current.versions[1]!.id };
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(renameSync).mockImplementation((from, to) => {
    const path = to.toString();
    const publish =
      target === '声明' ? path === config : dirname(path) === history && path.endsWith('.json');
    if (publish && !existsSync(ssh)) {
      vi.mocked(renameSync).mockImplementation(fs.renameSync);
      throw new Error('simulated failure');
    }
    fs.renameSync(from, to);
  });
  onTestFinished(() => {
    vi.mocked(renameSync).mockImplementation(fs.renameSync);
  });
  expect(() => restoreWorkspace(change, current.revision, config)).toThrow(/保存失败/);
  expect(readFileSync(config, 'utf8')).toBe(yaml);
  expect(readFileSync(ssh, 'utf8')).toBe(hosts);
  expect(readdirSync(history).toSorted()).toEqual(files);
  expect(existsSync(staging)).toBe(false);
});

it('清理过期历史失败时返回警告，保留已保存的声明和 SSH', async () => {
  const { config, ssh, history } = workspace();
  for (let i = 0; i < 9; i++) {
    saveHostChange({ kind: 'add', alias: `test${i}` }, listHosts(config).revision, config);
  }
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(unlinkSync).mockImplementation((file) => {
    const path = file.toString();
    if (dirname(path) === history && path.endsWith('.json')) throw new Error('simulated failure');
    fs.unlinkSync(file);
  });
  onTestFinished(() => {
    vi.mocked(unlinkSync).mockImplementation(fs.unlinkSync);
  });
  expect(saveHostChange(add, listHosts(config).revision, config)).toMatchObject({
    warning: expect.any(String),
  });
  expect(readFileSync(config, 'utf8')).toContain('web');
  expect(readFileSync(ssh, 'utf8')).toContain('HostName web.example');
});

it('初始化写入中断不发布残缺声明，允许直接重试', async () => {
  const { config, staging } = workspace();
  rmSync(config);
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(writeFileSync).mockImplementationOnce((path) => {
    fs.writeFileSync(path, 'services:');
    throw new Error('disk full');
  });
  expect(() => initializeWorkspace(config)).toThrow(WorkspaceEditError);
  expect(existsSync(config)).toBe(false);
  expect(existsSync(staging)).toBe(false);
  initializeWorkspace(config);
  expect(listHosts(config).hosts).toEqual([]);
});

it('中断标记阻止新的配置保存和主机操作，保留恢复现场', async () => {
  const { config, staging, revision } = workspace();
  mkdirSync(staging);
  expect(() => saveHostChange(add, revision, config)).toThrow(/中断/);
  await expect(preview({ kind: 'bootstrap', target: 'old' }, config)).rejects.toThrow(/中断/);
  expect(existsSync(staging)).toBe(true);
});
