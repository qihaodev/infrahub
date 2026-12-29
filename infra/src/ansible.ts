import { checkDownloadSpace, parseCatalog, planDownloads, publishDownload } from './backup.ts';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { Document, visit } from 'yaml';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ANSIBLE_ROOT } from './paths.ts';
import { stageDependencies, type Stage } from './workflow/plan.ts';
import { stageSucceeded, type HostResult, type RunStage } from './workflow/execute.ts';

import type { RunEvent } from './workflow/events.ts';
export type HostRun = {
  runStage: RunStage;
  close(): Promise<void>;
};

export type HostRunOptions = {
  askBecomePass: boolean;
  sshConfig: string | undefined;
  checkSshConfig: () => void;
  sshPassword?: { hosts: readonly string[]; password: string };
  stdio: 'inherit' | 'ignore';
  emit: (event: RunEvent) => void;
  onOutput?: (chunk: string, source: 'stdout' | 'stderr') => void;
};

/**
 * 一次运行只建一个工作目录：临时 inventory 与各阶段回传的结果都放在里面，结束后整体删除。
 * inventory 用 SSH 别名作主机名，Ansible 的 ssh 连接插件会直接 `ssh <别名>`。
 */
export async function openHostRun(options: HostRunOptions): Promise<HostRun> {
  const workDir = await mkdtemp(join(tmpdir(), 'infrahub-'));
  const inventoryPath = join(workDir, 'inventory.ini');
  const rootLogins = new Map<string, boolean>();

  // Ansible splits common arguments with shlex. Keep the path one argument for SSH, SCP and SFTP.
  const sshArgs = options.sshConfig
    ? [`--ssh-common-args=-F '${options.sshConfig.replaceAll("'", "'\\''")}'`]
    : [];

  return {
    async runStage(stage, hosts) {
      options.checkSshConfig();
      const inventory = await renderInventory(hosts, stage, options, rootLogins);
      if (inventory.ini !== undefined) await writeFile(inventoryPath, inventory.ini);
      // Services sharing a playbook must not inherit another instance's success markers.
      const resultDir = await mkdtemp(join(workDir, 'results-'));

      const context = {
        workDir,
        inventoryPath: inventory.stdin ? join(ANSIBLE_ROOT, 'inventory.sh') : inventoryPath,
        stdin: inventory.stdin,
        resultDir,
        ...options,
        sshArgs,
      };
      if (stage.download) return await pullBackups(stage, stage.download, hosts, context);
      const exitCode = await runPlaybook(stage, context);
      const results = await readResults(resultDir);
      const retained = new Map<string, string>();
      if (stage.operation === 'restore') {
        const files = await readdir(resultDir);
        await Promise.all(
          hosts.map(async (host) => {
            const name = `${host}.retained`;
            if (files.includes(name))
              retained.set(host, await readFile(join(resultDir, name), 'utf8'));
          }),
        );
      }
      return { hosts, exitCode, results, retained };
    },

    async close() {
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

const exec = promisify(execFile);
const sshLookupBatchSize = 4;

// Ansible skips sudo for a known root login, but cannot see OpenSSH's User setting.
// Inventory has higher precedence than ansible.cfg, so preserve any explicit remote_user.
const rootUser = "{{ lookup('ansible.builtin.config', 'DEFAULT_REMOTE_USER') or 'root' }}";

async function usesRootLogin(host: string, config?: string) {
  if (process.env.ANSIBLE_REMOTE_USER) return false;
  const args = config ? ['-G', '-F', config, host] : ['-G', host];
  try {
    const { stdout } = await exec('ssh', args, { timeout: 5_000 });
    return /^user root$/m.test(stdout);
  } catch {
    // Never assume root on lookup failure. Let the actual SSH connection report diagnostics.
    return false;
  }
}

async function renderInventory(
  hosts: readonly string[],
  stage: Stage,
  { sshConfig, sshPassword: auth }: HostRunOptions,
  rootLogins: Map<string, boolean>,
) {
  const providers = [
    ...new Set(
      stageDependencies(stage)
        .map(({ target }) => target)
        .filter((host) => !hosts.includes(host)),
    ),
  ];
  const connections = [...hosts, ...providers];
  const pending = connections.filter((host) => !rootLogins.has(host));
  for (let i = 0; i < pending.length; i += sshLookupBatchSize) {
    const batch = pending.slice(i, i + sshLookupBatchSize);
    // Limit concurrent ssh -G processes across targets and providers.
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(
      batch.map(async (host) => {
        rootLogins.set(host, await usesRootLogin(host, sshConfig));
      }),
    );
  }
  if (auth && connections.some((host) => auth.hosts.includes(host))) {
    // Ansible's script inventory inherits stdin. Neither the password nor a reversible
    // encoding of it belongs in a file, argv or the environment inherited by SSH.
    const hostvars = Object.fromEntries(
      connections.map((host) => [
        host,
        {
          ansible_connection: 'ssh',
          ansible_user: rootLogins.get(host) ? rootUser : undefined,
          // Treat Jinja syntax in a password as literal data, including on older ansible-core.
          ansible_password: auth.hosts.includes(host)
            ? { __ansible_unsafe: auth.password }
            : undefined,
        },
      ]),
    );
    return {
      stdin: JSON.stringify({
        targets: { hosts },
        providers: { hosts: providers },
        _meta: { hostvars },
      }),
    };
  }
  // Override transport defaults on remote hosts only; delegate_to: localhost stays local.
  function remote(host: string) {
    const user = rootLogins.get(host) ? ` ansible_user="${rootUser}"` : '';
    return `${host} ansible_connection=ssh${user}`;
  }
  const ini = [
    '[targets]',
    ...hosts.map(remote),
    ...(providers.length ? ['[providers]', ...providers.map(remote)] : []),
    '',
  ].join('\n');
  return { ini };
}

type PlaybookContext = HostRunOptions & {
  workDir: string;
  stdin?: string;
  inventoryPath: string;
  resultDir: string;
  askBecomePass: boolean;
  sshArgs: string[];
};

async function pullBackups(
  stage: Stage,
  download: NonNullable<Stage['download']>,
  hosts: readonly string[],
  context: PlaybookContext,
) {
  const outcome = (exitCode: number, results = new Map<string, HostResult>()) => ({
    hosts,
    exitCode,
    results,
  });
  const discovery = await runPlaybook({ ...stage, playbook: 'backup/catalog.yml' }, context);
  if (discovery !== 0) return outcome(discovery);
  const snapshots = parseCatalog(
    await readFile(join(context.resultDir, 'catalog'), 'utf8'),
    stage.vars?.infrahub_snapshot,
  );
  const pending = await planDownloads(snapshots, download.directory, download.output);
  context.emit({ type: 'catalog', total: snapshots.length, pending: pending.length });
  if (!pending.length) return outcome(0, new Map(hosts.map((host) => [host, { host }])));
  const directory = download.output ? dirname(download.output) : download.directory;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const bytes = await checkDownloadSpace(directory, pending);
  context.emit({ type: 'download', bytes: Number(bytes), directory });
  const staging = await mkdtemp(join(directory, '.infra-fetch-'));
  try {
    const code = await runPlaybook(stage, context, {
      infrahub_snapshots: pending.map((entry) => entry.id),
      infrahub_staging: staging,
    });
    const result = outcome(code, await readResults(context.resultDir));
    if (stageSucceeded(result)) {
      for (const entry of pending) {
        // Verify and publish one archive at a time to bound concurrent disk I/O.
        // eslint-disable-next-line no-await-in-loop
        await publishDownload(join(staging, entry.id, 'backup.tar.gz'), entry.output, entry.digest);
        context.emit({ type: 'verified', path: entry.output });
      }
    }
    return result;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function runPlaybook(
  stage: Stage,
  context: PlaybookContext,
  transferVars: Record<string, unknown> = {},
): Promise<number> {
  // Inline service configuration can exceed argv limits and must not appear in process listings.
  const varsFile = join(context.workDir, 'vars.yml');
  const vars = new Document({
    ...stage.vars,
    ...transferVars,
    infrahub_result_dir: context.resultDir,
  });
  // Older ansible-core versions otherwise evaluate native application templates as Jinja.
  visit(vars, {
    Scalar(_, node) {
      if (typeof node.value === 'string' && /\{[{%#]/.test(node.value)) node.tag = '!unsafe';
    },
  });
  await writeFile(varsFile, vars.toString({ defaultStringType: 'QUOTE_DOUBLE', lineWidth: 0 }), {
    mode: 0o600,
  });
  const args = [
    '--inventory',
    context.inventoryPath,
    join(ANSIBLE_ROOT, stage.playbook),
    '--extra-vars',
    `@${varsFile}`,
    ...context.sshArgs,
    ...(context.askBecomePass ? ['-K'] : []),
  ];
  // A single backup-pull stage may spend minutes verifying local archives between playbooks.
  context.checkSshConfig();
  return await spawnAnsiblePlaybook(args, context);
}

function spawnAnsiblePlaybook(
  args: readonly string[],
  { stdio, onOutput, workDir, stdin }: PlaybookContext,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('ansible-playbook', [...args], {
      stdio: [stdin ? 'pipe' : stdio, onOutput ? 'pipe' : stdio, onOutput ? 'pipe' : stdio],
      env: {
        ...process.env,
        // The same SSH alias can point to different machines in different environments.
        ANSIBLE_SSH_CONTROL_PATH_DIR: workDir,
        ...(onOutput && { PYTHONUNBUFFERED: '1' }),
        ...(stdio === 'ignore' && { ANSIBLE_ASK_PASS: 'false', ANSIBLE_BECOME_ASK_PASS: 'false' }),
      },
    });
    // A failing consumer must not crash the process or trigger workspace cleanup while
    // Ansible is running. Keep draining both pipes until the child closes.
    let outputError: Error | undefined;
    if (stdin && child.stdin) {
      child.stdin.once('error', (error) => {
        outputError ??= error;
      });
      child.stdin.end(stdin);
    }
    if (onOutput) {
      for (const source of ['stdout', 'stderr'] as const) {
        const stream = child[source];
        stream?.once('error', (error) => {
          outputError ??= error;
        });
        stream?.setEncoding('utf8').on('data', (chunk: string) => {
          if (outputError) return;
          try {
            onOutput(chunk, source);
          } catch (cause) {
            outputError = new Error('Ansible output callback failed', { cause });
          }
        });
      }
    }
    child.once('error', (error: NodeJS.ErrnoException) => {
      reject(
        new Error(
          error.code === 'ENOENT'
            ? 'ansible-playbook was not found on PATH; install ansible-core first'
            : `Failed to start ansible-playbook: ${error.message}`,
        ),
      );
    });
    child.once('close', (code) => {
      if (outputError) reject(outputError);
      else resolve(code ?? 1);
    });
  });
}

async function readResults(resultDir: string): Promise<Map<string, HostResult>> {
  const names = (await readdir(resultDir)).filter((name) => name.endsWith('.json')).toSorted();
  const results = await Promise.all(
    names.map(async (name) => {
      const path = join(resultDir, name);
      return parseResult(await readFile(path, 'utf8'), path);
    }),
  );
  return new Map(results.map((result) => [result.host, result]));
}

/**
 * 只保留约定字段：playbook 里多写的键不进展示层，回传内容的变化不会渗到 CLI。
 */
function parseResult(text: string, path: string): HostResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON; check the playbook result task`);
  }
  if (!isRecord(value) || typeof value.host !== 'string') {
    throw new Error(`${path} is missing the host field; check the playbook result task`);
  }

  const result: HostResult = { host: value.host };
  if (Array.isArray(value.pending)) {
    result.pending = value.pending.filter((item): item is string => typeof item === 'string');
  }
  if (typeof value.changed === 'boolean') {
    result.changed = value.changed;
  }
  if (value.backup !== undefined) {
    const backup = value.backup;
    if (!isRecord(backup) || typeof backup.id !== 'string' || typeof backup.path !== 'string')
      throw new Error(`${path} has invalid backup metadata`);
    result.backup = { id: backup.id, path: backup.path };
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
