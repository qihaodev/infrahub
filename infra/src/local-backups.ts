import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { statArchivePair } from './backup.ts';
import { backupDirectory } from './paths.ts';
import { validateCommand, type Instance } from './workflow/command.ts';

// 归档脚本用 UTC 创建时间和 UUID 的前 12 位区分同秒快照。下载或迁移会改变本地文件时间。
const SNAPSHOT_ID = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[a-f0-9]{12}$/;

function snapshotTimeFromId(id: string) {
  const parts = SNAPSHOT_ID.exec(id);
  if (!parts) return;
  const [, year, month, day, hour, minute, second] = parts;
  return `${year}-${month}-${day} ${hour}:${minute}:${second} UTC`;
}

export function listBackups(instance: Instance) {
  validateCommand({ kind: 'backup-pull', instance });
  return listLocalBackups(backupDirectory(instance.service, instance.target));
}

export async function listLocalBackups(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    },
  );
  const choices = await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory()) return;
      const time = snapshotTimeFromId(entry.name);
      if (!time) return;
      const path = join(directory, entry.name, 'backup.tar.gz');
      const [archive, sidecar] = await statArchivePair(path);
      if (!archive?.isFile() || !sidecar?.isFile()) return;
      return { id: entry.name, path, time, bytes: archive.size };
    }),
  );
  return choices
    .filter((choice) => choice !== undefined)
    .toSorted((a, b) => b.id.localeCompare(a.id));
}
