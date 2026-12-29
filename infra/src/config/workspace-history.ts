import { hash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { WorkspaceEditError } from './issues.ts';

type Version = { yaml: string | null; ssh: string | null; label: string };
const limit = 10;

// Declarations sharing one directory also share ssh_config, but not their revision history.
function history(config: string, create = false) {
  const dir = join(dirname(config), '.infrahub-history');
  const prefix = hash('sha256', basename(config)).slice(0, 16) + '-';
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid!()))
    throw new WorkspaceEditError(
      '历史目录必须是当前用户独享的普通目录（0700）。使用 WSL 时请将工作区移到 Linux 文件系统。',
    );
  const ids = stat
    ? readdirSync(dir)
        .filter(
          (name) =>
            name.startsWith(prefix) &&
            /^\d{13}-[a-f0-9]{64}\.json$/.test(name.slice(prefix.length)),
        )
        .map((name) => name.slice(prefix.length, -5))
        .toSorted((a, b) => b.localeCompare(a))
    : [];
  const path = (id: string) => join(dir, `${prefix}${id}.json`);
  function parse(id: string): Version {
    if (!ids.includes(id)) throw new Error('Unknown version');
    const file = path(id);
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('Expected a regular file');
    const text = readFileSync(file, 'utf8');
    if (hash('sha256', text) !== id.slice(14)) throw new Error('Damaged version');
    const { yaml, ssh, label } = JSON.parse(text);
    if (
      ![yaml, ssh].every(
        (value) => value === null || (typeof value === 'string' && !value.includes('\0')),
      )
    )
      throw new Error('Invalid version');
    return { yaml, ssh, label: typeof label === 'string' ? label : '历史配置' };
  }
  function read(id: string) {
    try {
      return parse(id);
    } catch {
      throw new WorkspaceEditError('历史版本损坏或不可读，请选择其他版本。');
    }
  }
  return { ids, read, path };
}

export function loadVersions(config: string) {
  const { ids, read } = history(config);
  return { ids, read };
}

// Publish only complete pairs, under the same exclusive lock as the workspace edit.
export function remember(config: string, staging: string, version: Version) {
  const { ids, path, read } = history(config, true);
  const latest = ids[0];
  if (latest) {
    try {
      const previous = read(latest);
      if (previous.yaml === version.yaml && previous.ssh === version.ssh) return;
    } catch {
      // Don't let a damaged latest backup block recovery from an older one.
    }
  }
  const text = JSON.stringify(version);
  const digest = hash('sha256', text);
  const time = Math.max(Date.now(), latest ? Number(latest.slice(0, 13)) + 1 : 0);
  const temp = join(staging, 'history.new');
  writeFileSync(temp, text, { flag: 'wx', mode: 0o600, flush: true });
  renameSync(temp, path(`${time}-${digest}`));
}

export function trimHistory(config: string) {
  const { ids, path, read } = history(config);
  const retained = new Set<string>();
  for (const id of ids) {
    // The file digest includes the label, but retention is based on file contents alone.
    let digest;
    try {
      const { yaml, ssh } = read(id);
      digest = hash('sha256', JSON.stringify([yaml, ssh]));
    } catch {
      digest = id;
    }
    if (retained.size >= limit || retained.has(digest)) unlinkSync(path(id));
    else retained.add(digest);
  }
}
