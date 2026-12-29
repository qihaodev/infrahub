import { hash } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../paths.ts';
import { WorkspaceEditError } from './issues.ts';
import { schemaUrl } from './schema.ts';
import { parseConfig, validateConfig } from './validation.ts';
import { remember, trimHistory } from './workspace-history.ts';

export { WorkspaceEditError };

export function declaration(text: string) {
  try {
    const data = parseConfig(text);
    if (validateConfig(data).valid) return data;
  } catch {
    // Parser diagnostics can include unrelated business configuration.
  }
  throw new WorkspaceEditError('请先修复部署声明中的配置错误。');
}

const staging = (config: string) => join(dirname(config), '.infrahub-edit');
const interrupted = '工作区正在保存或上次保存被中断。请先核对 .infrahub-edit 和两份配置。';

export function checkWorkspaceEdit(config: string) {
  if (lstatSync(staging(config), { throwIfNoEntry: false }))
    throw new WorkspaceEditError(interrupted, 'conflict');
}

function reserved(config: string) {
  return ['ssh_config', '.infrahub-edit', '.infrahub-history'].includes(
    basename(config).toLowerCase(),
  );
}

export function canInitializeWorkspace(source = DEFAULT_CONFIG) {
  const config = resolve(source);
  if (reserved(config)) return false;
  try {
    checkWorkspaceEdit(config);
    // A dangling symlink is an existing entry, not an empty workspace.
    return !lstatSync(config, { throwIfNoEntry: false }) && statSync(dirname(config)).isDirectory();
  } catch {
    return false;
  }
}

export function initializeWorkspace(source = DEFAULT_CONFIG) {
  const config = resolve(source);
  if (!canInitializeWorkspace(config))
    throw new WorkspaceEditError('声明已存在或路径不可用，请重新加载。', 'conflict');
  const schema = relative(dirname(config), fileURLToPath(schemaUrl))
    .split('/')
    .map(encodeURIComponent)
    .join('/');
  const text = `# yaml-language-server: $schema=${schema}\n\nservices: {}\ntargets: {}\n`;
  const dir = acquireStaging(config);
  try {
    // Publish only after flushing the complete template. A competing creator always wins.
    const temp = join(dir, 'declaration.new');
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600, flush: true });
    linkSync(temp, config);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new WorkspaceEditError('声明已存在，请重新加载。', 'conflict');
    throw new WorkspaceEditError('无法创建声明，请检查工作区目录和写入权限。');
  } finally {
    clearStaging(dir);
  }
}

function read(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1n)
    throw new WorkspaceEditError('只能编辑独立的普通配置文件，不支持链接。');
  const bytes = readFileSync(path);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || text.includes('\0'))
    throw new WorkspaceEditError(
      '配置文件必须是 UTF-8 文本。请先将损坏的文件移到安全位置，再从历史恢复。',
    );
  const id = [stat.dev, stat.ino, stat.ctimeNs, hash('sha256', bytes)].join(':');
  return { text, id, mode: Number(stat.mode) & 0o600, ino: stat.ino };
}

export function exportDeclaration(source = DEFAULT_CONFIG) {
  const config = resolve(source);
  checkWorkspaceEdit(config);
  const yaml = read(config);
  if (!yaml || reserved(config)) throw new WorkspaceEditError('找不到部署声明。');
  declaration(yaml.text);
  return yaml.text;
}

function snapshot(config: string) {
  const sshPath = join(dirname(config), 'ssh_config');
  if (reserved(config)) throw new WorkspaceEditError('声明路径与工作区保留文件冲突。');
  const yaml = read(config);
  const ssh = read(sshPath);
  const revision = hash('sha256', JSON.stringify([config, yaml?.id, ssh?.id]));
  return { config, yaml, sshPath, ssh, revision };
}

export function readRecoveryTarget(source: string) {
  const config = resolve(source);
  checkWorkspaceEdit(config);
  const files = snapshot(config);
  checkWorkspaceEdit(config);
  return files;
}

export function readWorkspaceFiles(source: string) {
  const files = readRecoveryTarget(source);
  if (!files.yaml) throw new WorkspaceEditError('找不到部署声明，请先创建工作区。');
  return { ...files, yaml: files.yaml };
}

export function checkRevision(actual: string, expected: string) {
  if (actual !== expected)
    throw new WorkspaceEditError('配置已变化，请刷新后重新预览。', 'conflict');
}

// The directory is both an exclusive writer lock and a recovery marker. A killed process
// must not leave a partially updated pair eligible for the next SSH operation.
function acquireStaging(config: string) {
  const dir = staging(config);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new WorkspaceEditError(interrupted, 'conflict');
    throw new WorkspaceEditError('无法创建暂存目录，请检查工作区写入权限。');
  }
  return dir;
}

export function writeWorkspaceFiles(
  files: ReturnType<typeof snapshot>,
  yaml: string,
  ssh: string | undefined,
  { action, subject }: { action: string; subject?: string },
): { warning?: string } {
  const { config, sshPath, revision } = files;
  const suffix = subject ? ` · ${subject}` : '';
  const changes = [
    { name: 'ssh', path: sshPath, original: files.ssh, text: ssh },
    { name: 'declaration', path: config, original: files.yaml, text: yaml },
  ].filter(({ original, text }) => text !== original?.text);
  const dir = acquireStaging(config);
  const published: Array<{ change: (typeof changes)[number]; ino?: bigint }> = [];
  try {
    for (const { name, text, original } of changes) {
      const temp = join(dir, name + '.new');
      if (original && !(original.mode & 0o200))
        throw new WorkspaceEditError('配置文件为只读，无法保存。');
      if (text === undefined) continue;
      writeFileSync(temp, text, { flag: 'wx', mode: 0o600, flush: true });
      if (original) chmodSync(temp, original.mode);
    }
    checkRevision(snapshot(config).revision, revision);
    if (files.yaml || (files.ssh && files.ssh.text !== ssh))
      remember(config, dir, {
        yaml: files.yaml?.text ?? null,
        ssh: files.ssh?.text ?? null,
        label: `${action}前${suffix}`,
      });
    for (const change of changes) {
      const { name, path, original, text } = change;
      const temp = join(dir, name + '.new');
      const ino = text === undefined ? undefined : lstatSync(temp, { bigint: true }).ino;
      if (original) {
        checkRevision(read(path)?.id ?? '', original.id);
        const backup = join(dir, name + '.old');
        linkSync(path, backup);
        if (
          lstatSync(backup, { bigint: true }).ino !== original.ino ||
          readFileSync(backup, 'utf8') !== original.text
        )
          throw new WorkspaceEditError('配置已变化，请刷新后重新预览。', 'conflict');
        if (text === undefined) unlinkSync(path);
        else renameSync(temp, path);
      } else {
        linkSync(temp, path);
      }
      published.push({ change, ino });
    }
    // Keep the saved state recoverable even if the user deletes it before the next edit.
    remember(config, dir, { yaml, ssh: ssh ?? null, label: action + suffix });
  } catch (error) {
    try {
      for (const {
        change: { name, path, original, text },
        ino,
      } of published.toReversed()) {
        // Another editor may already have replaced the published file.
        if (ino === undefined) {
          linkSync(join(dir, name + '.old'), path);
          continue;
        }
        if (lstatSync(path, { bigint: true }).ino !== ino || readFileSync(path, 'utf8') !== text)
          throw new Error('Concurrent edit', { cause: error });
        if (original) renameSync(join(dir, name + '.old'), path);
        else unlinkSync(path);
      }
    } catch {
      throw new WorkspaceEditError(interrupted, 'conflict');
    }
    clearStaging(dir);
    if (error instanceof WorkspaceEditError) throw error;
    throw new WorkspaceEditError('保存失败，未应用变更。请检查配置文件权限。');
  }
  try {
    trimHistory(config);
    return {};
  } catch {
    return { warning: '历史清理失败，请检查 .infrahub-history 目录。' };
  } finally {
    clearStaging(dir);
  }
}

function clearStaging(dir: string) {
  try {
    rmSync(dir, { recursive: true });
  } catch {
    throw new WorkspaceEditError('暂存目录清理失败，请核对工作区文件，勿重复保存。', 'conflict');
  }
}
