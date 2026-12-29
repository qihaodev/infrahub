import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export async function verifiedArchivePath(file: string): Promise<string> {
  const path = resolve(file);
  await verifyArchive(path);
  return path;
}

export async function verifyArchive(path: string): Promise<string> {
  const sidecar = await readFile(`${path}.sha256`, 'utf8');
  const expected = /^([a-f0-9]{64})(?: [ *][^\r\n]+)?\n?$/.exec(sidecar)?.[1];
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (!expected || hash.digest('hex') !== expected) throw new Error(`Checksum mismatch: ${path}`);
  return expected;
}

/** Publish only verified files, never replacing an operator's existing copy. */
export async function publishDownload(source: string, output: string, expectedDigest: string) {
  // Fetch staging is on the destination filesystem; keep unverified files out of the snapshot tree.
  const staging = await mkdtemp(join(dirname(source), '.infra-pull-'));
  try {
    const archive = join(staging, 'backup.tar.gz');
    await copyFile(source, archive);
    await chmod(archive, 0o600);
    await copyFile(source + '.sha256', archive + '.sha256');
    await chmod(archive + '.sha256', 0o600);
    const digest = await verifyArchive(archive);
    // A matching sidecar alone cannot detect replacement of the pair after catalog discovery.
    if (digest !== expectedDigest) throw new Error(`Remote snapshot changed: ${output}`);
    await writeFile(archive + '.sha256', `${digest}  ${basename(output)}\n`, { mode: 0o600 });
    await mkdir(dirname(output), { recursive: true, mode: 0o700 });
    await link(archive + '.sha256', output + '.sha256');
    try {
      await link(archive, output);
    } catch (error) {
      await rm(output + '.sha256');
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export type Snapshot = { id: string; size: number; digest: string };

export function parseCatalog(text: string, requested?: string): Snapshot[] {
  const entries: unknown = JSON.parse(text);
  if (!Array.isArray(entries)) throw new Error('Invalid backup catalog');
  const seen = new Set<string>();
  const snapshots = entries.map((entry: Snapshot) => {
    if (
      !entry ||
      typeof entry.id !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.id) ||
      seen.has(entry.id) ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      typeof entry.digest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(entry.digest)
    )
      throw new Error('Invalid backup catalog entry');
    seen.add(entry.id);
    return entry;
  });
  if (requested && (snapshots.length !== 1 || !seen.has(requested)))
    throw new Error(`Missing snapshot: ${requested}`);
  if (!snapshots.length) throw new Error('No remote snapshots found for this instance.');
  return snapshots;
}

async function fileAt(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function statArchivePair(path: string) {
  return Promise.all([fileAt(path), fileAt(path + '.sha256')]);
}

export async function planDownloads(
  snapshots: Snapshot[],
  directory: string,
  customOutput?: string,
) {
  const pending = [];
  for (const snapshot of snapshots) {
    const output = customOutput ?? join(directory, snapshot.id, 'backup.tar.gz');
    // Bound open files and disk reads independently of snapshot count.
    // eslint-disable-next-line no-await-in-loop
    const [archive, sidecar] = await statArchivePair(output);
    if (!archive && !sidecar) pending.push({ ...snapshot, output });
    else if (
      !archive?.isFile() ||
      !sidecar?.isFile() ||
      archive.size !== snapshot.size ||
      // eslint-disable-next-line no-await-in-loop
      (await verifyArchive(output)) !== snapshot.digest
    )
      throw new Error(`Conflicting local backup: ${output}`);
  }
  return pending;
}

export async function checkDownloadSpace(directory: string, pending: Snapshot[]) {
  const { bavail, bsize } = await statfs(directory, { bigint: true });
  const bytes = pending.reduce((total, entry) => total + BigInt(entry.size), 0n);
  // Fetched archives coexist with verified copies until the batch is published.
  const overheadPerSnapshot = 16n * 1024n; // Allow space for sidecars and directory entries.
  const required = bytes * 2n + BigInt(pending.length) * overheadPerSnapshot;
  if (bavail * bsize < required)
    throw new Error(`Not enough disk space in ${directory}: need ${required} bytes`);
  return bytes;
}
