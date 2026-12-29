import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { setInterval as ticks } from 'node:timers/promises';
import { promisify } from 'node:util';
import { findSshConfig, loadDeployment, selectTargets } from './config/config.ts';
import { ConfigError } from './config/issues.ts';
import { DEFAULT_CONFIG } from './paths.ts';
import { contracts } from './services/registry.ts';
import { validateInstance, type Instance } from './workflow/command.ts';

const exec = promisify(execFile);
const exitCleanups = new Set<() => void>();

// Explicit process.exit() cannot wait for the children's close events.
function cleanupOnExit() {
  for (const cleanup of exitCleanups) cleanup();
}

function removeSocketDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    console.warn('Failed to remove SSH control socket directory');
  }
}

function supervise(child: ChildProcess, signal?: AbortSignal, dir?: string) {
  let stopped = false;
  let force: NodeJS.Timeout | undefined;
  function kill() {
    if (!stopped) child.kill('SIGKILL');
  }
  function close() {
    if (stopped || force) return;
    force = setTimeout(kill, 1000).unref();
    child.kill();
  }
  function onExit() {
    kill();
    if (dir) removeSocketDir(dir);
  }
  if (!exitCleanups.size) process.once('exit', cleanupOnExit);
  exitCleanups.add(onExit);
  signal?.addEventListener('abort', close, { once: true });
  const closed = new Promise<void>((done) => {
    child.on('error', () => {
      if (!child.pid) stopped = true;
    });
    child.once('close', () => {
      stopped = true;
      clearTimeout(force);
      exitCleanups.delete(onExit);
      if (!exitCleanups.size) process.off('exit', cleanupOnExit);
      signal?.removeEventListener('abort', close);
      if (dir) removeSocketDir(dir);
      done();
    });
  });
  return {
    close,
    closed,
    get stopped() {
      return stopped;
    },
  };
}

async function localPort() {
  await using server = createServer();
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', ready);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No local port');
  return address.port;
}

export async function openManagementTunnel(
  instance: Instance,
  config = DEFAULT_CONFIG,
  signal?: AbortSignal,
) {
  validateInstance(instance);
  const { service, target } = instance;
  const source = resolve(config);
  const deployment = await loadDeployment(source);
  selectTargets(deployment, { service, target });
  const definition = deployment.services.get(service)!;
  const entry = contracts.get(definition.use)?.management;
  const remote = entry && definition.config[entry.port];
  if (
    !entry ||
    typeof remote !== 'number' ||
    !Number.isInteger(remote) ||
    remote < 1 ||
    remote > 65535
  )
    throw new ConfigError(['No management endpoint for this instance']);
  signal?.throwIfAborted();
  const ssh = findSshConfig(source);
  // A dedicated master ignores configured forwards and cannot attach to an unrelated SSH session.
  // Keep the socket short even on macOS, where the per-user temp path can exceed sun_path.
  const dir = mkdtempSync('/tmp/infrahub-');
  const socket = `${dir}/master`;
  let child: ChildProcess;
  try {
    child = spawn(
      'ssh',
      [
        ...(ssh ? ['-F', ssh] : []),
        '-M',
        '-N',
        '-T',
        '-S',
        socket,
        '-o',
        'ControlPersist=no',
        '-o',
        'ForkAfterAuthentication=no',
        '-o',
        'ClearAllForwardings=yes',
        '-o',
        'PermitLocalCommand=no',
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'ConnectTimeout=10',
        '-o',
        'ServerAliveInterval=30',
        '-o',
        'ServerAliveCountMax=2',
        target,
      ],
      { stdio: 'ignore', env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' } },
    );
  } catch (error) {
    removeSocketDir(dir);
    throw error;
  }
  const master = supervise(child, signal, dir);
  try {
    const deadline = Date.now() + 15_000;
    for await (const now of ticks(50, Date.now, { signal })) {
      if (master.stopped || now() >= deadline) throw new Error('SSH connection failed');
      if (existsSync(socket)) break;
    }
    const port = await localPort();
    signal?.throwIfAborted();
    // The master acknowledges the actual bind. A competing listener must never get the browser tab.
    const forward = exec('ssh', [
      '-F',
      'none',
      '-S',
      socket,
      '-O',
      'forward',
      '-L',
      `127.0.0.1:${port}:127.0.0.1:${remote}`,
      target,
    ]);
    const timeout = AbortSignal.timeout(5000);
    const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const forwarding = supervise(forward.child, limit);
    try {
      await forward;
    } finally {
      await forwarding.closed;
      limit.throwIfAborted();
    }
    if (master.stopped) throw new Error('SSH connection closed');
    // Cookies are scoped by host, not port. Isolate independent management sessions.
    const url = new URL(`http://${randomUUID()}.localhost:${port}`);
    url.pathname = entry.path;
    return { url: url.href, close: master.close, closed: master.closed };
  } catch (error) {
    master.close();
    await master.closed;
    throw error;
  }
}
