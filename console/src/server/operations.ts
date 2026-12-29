import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ConfigError, preview, run, type Row } from '@infrahub/infra';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  connectionHosts,
  logLimit,
  type Action,
  type Job,
  type Review,
  type SshPassword,
  type Update,
} from '../shared/operations.ts';
import { prepareAction, type Prepared } from './backups.ts';
import { backupIdentity, snapshot, sshIdentity, watchInputs } from './inputs.ts';
import { readDeclaration } from './inventory.ts';
import { createOutput, filterOutput } from './output.ts';

type Pending = { review: Review; inputs: string; ssh: string; prepared: Prepared };

// Never include raw Ansible output in a job snapshot or the general event stream.
type Execution = { job: Job; output: ReturnType<typeof createOutput> };

const reviewLifetime = 5 * 60_000;
const stale = { error: '计划已过期、被替换或输入发生变化，请重新预览。' };

function allowed(value: unknown): value is Action {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false;
  if (value.kind === 'backup-pull') return !('output' in value || 'snapshot' in value);
  if (value.kind === 'restore') {
    if (!('source' in value)) return false;
    const { source } = value;
    return (
      !!source &&
      typeof source === 'object' &&
      'kind' in source &&
      source.kind === 'local' &&
      'id' in source &&
      'instance' in source &&
      Object.keys(source).length === 3
    );
  }
  return (
    value.kind === 'check' ||
    value.kind === 'bootstrap' ||
    value.kind === 'deploy' ||
    value.kind === 'backup'
  );
}

function validPassword(value: unknown, review: Review): value is SshPassword {
  if (!value || typeof value !== 'object' || !('hosts' in value) || !('password' in value))
    return false;
  const { hosts, password } = value;
  const allowedHosts = new Set(connectionHosts(review.plan, review.dependencies));
  return (
    Object.keys(value).length === 2 &&
    Array.isArray(hosts) &&
    hosts.length > 0 &&
    hosts.every((host) => allowedHosts.has(host)) &&
    typeof password === 'string' &&
    password.length > 0 &&
    password.length <= 1024 &&
    password.isWellFormed() &&
    !/[\r\n\0]/.test(password)
  );
}

function matchesInputs(config: string, expected: string, read = snapshot) {
  try {
    return read(config) === expected;
  } catch {
    return false;
  }
}

function unchanged(config: string, inputs: string, { archive }: Prepared) {
  return (
    matchesInputs(config, inputs) &&
    (!archive || matchesInputs(archive.path, archive.identity, backupIdentity))
  );
}

function createPreviews(config: string) {
  let latestPreview: string | undefined;
  let pending: Pending | undefined;

  async function replace(command: Action) {
    const id = randomUUID();
    latestPreview = id;
    pending = undefined;
    const ssh = sshIdentity(config);
    const inputs = snapshot(config, ssh);
    const prepared = await prepareAction(command, config);
    const plan = await preview(prepared.command, config);
    // The CLI can bootstrap an undeclared SSH alias. Console only operates on declared hosts.
    if (command.kind === 'bootstrap' && command.target !== undefined) {
      const { targets } = await readDeclaration(config);
      if (!Object.hasOwn(targets, command.target)) throw new ConfigError(['Undeclared host']);
    }
    if (latestPreview !== id || !unchanged(config, inputs, prepared)) return;
    const review: Review = {
      id,
      command,
      plan,
      dependencies: prepared.dependencies,
      expires: Date.now() + reviewLifetime,
    };
    pending = { review, inputs, ssh, prepared };
    return review;
  }

  function consume(review: Review) {
    if (!pending || pending.review !== review) return;
    const candidate = pending;
    pending = undefined;
    // File notifications can lag behind an editor save.
    if (Date.now() >= review.expires || !unchanged(config, candidate.inputs, candidate.prepared))
      return;
    return candidate;
  }

  function invalidate() {
    latestPreview = undefined;
    pending = undefined;
  }

  return { replace, current: () => pending?.review, consume, invalidate };
}

async function execute(
  config: string,
  { inputs, ssh, prepared }: Pending,
  { job, output }: Execution,
  publish: (update: Update) => void,
  sshPassword?: SshPassword,
) {
  const sshChanged = new Error(
    'SSH 配置已变更或不可用，本阶段未启动。已执行阶段不会回滚，请检查主机状态并重新预览。',
  );
  const log = filterOutput(output.append, sshPassword?.password);
  function record(rows: Row[]) {
    job.rows = rows.map(({ host, operation, service, status, reason, result, retainedPath }) => ({
      host,
      operation,
      service,
      status,
      reason,
      pending: result?.pending?.map(log.redact),
      changed: result?.changed,
      backupId: result?.backup && log.redact(result.backup.id),
      retainedPath: retainedPath && log.redact(retainedPath),
    }));
  }
  try {
    const outcome = await run(prepared.command, {
      config,
      sshPassword,
      onOutput: log.write,
      onEvent(event) {
        // run() reads the declaration again. Reject a scope change before it opens a host session.
        if (event.type === 'planned') {
          if (!isDeepStrictEqual(event.preview, job.plan) || !unchanged(config, inputs, prepared))
            throw new ConfigError(['Plan changed']);
          return;
        }
        if (event.type === 'interrupted') return record(event.rows);
        if (event.type !== 'started' && event.type !== 'finished') return;
        if (event.type === 'started' && !matchesInputs(config, ssh, sshIdentity)) throw sshChanged;
        const entry = { time: Date.now(), event };
        job.events.push(entry);
        if (job.events.length > logLimit) job.events.shift();
        publish({ entry });
      },
    });
    if (job.command.kind === 'backup-pull') job.downloaded = outcome.archives.length;
    record(outcome.rows);
    job.status = outcome.status === 'ok' ? 'ok' : 'failed';
  } catch (error) {
    job.status = 'failed';
    if (error === sshChanged) job.error = sshChanged.message;
    else if (error instanceof ConfigError)
      job.error = '声明、执行计划或 SSH 配置已变更或不可用。请刷新声明并重新预览。';
    else job.error = '执行中断，请检查本地 Ansible 环境和主机实际状态。';
  } finally {
    log.flush();
    output.close();
    job.ended = Date.now();
    publish({ job });
  }
}

export function operations(config: string, onRun?: (done: Promise<void>) => void) {
  const api = new Hono();
  const previews = createPreviews(config);
  let current: Execution | undefined;
  const listeners = new Set<(message: string) => void>();
  let stopWatching: (() => void) | undefined;
  let notifiedInputs: string | undefined;

  function running() {
    return current?.job.status === 'running';
  }

  function changed() {
    // A local save and both file watchers can report the same workspace revision.
    // A delayed duplicate must not invalidate a fresh preview.
    try {
      const inputs = listeners.size ? snapshot(config) : undefined;
      if (inputs !== undefined && notifiedInputs === inputs) return;
      notifiedInputs = inputs;
    } catch {
      notifiedInputs = undefined;
    }
    previews.invalidate();
    publish({ changed: true });
  }

  function publish(update: Update) {
    const message = JSON.stringify(update);
    for (const send of listeners) send(message);
  }

  api.post('/preview', async (c) => {
    const command: unknown = await c.req.json().catch(() => null);
    if (!allowed(command)) return c.json({ error: '不支持此操作。' }, 400);
    if (running()) return c.json({ error: '已有任务正在执行。' }, 409);
    try {
      const review = await previews.replace(command);
      if (!review) return c.json(stale, 409);
      return c.json(review);
    } catch {
      const error =
        command.kind === 'restore'
          ? '无法预览恢复，请检查来源与目标实例是否匹配、本地快照、校验文件和 SSH 配置。'
          : '无法生成计划，请刷新声明并检查所选范围及 SSH 配置。';
      return c.json({ error }, 422);
    }
  });

  api.post('/run', async (c) => {
    const input: unknown = await c.req.json().catch(() => null);
    const review = previews.current();
    if (running()) return c.json({ error: '已有任务正在执行。' }, 409);
    if (
      !review ||
      typeof input !== 'object' ||
      !input ||
      !('id' in input) ||
      input.id !== review.id ||
      Object.keys(input).some((key) => key !== 'id' && key !== 'sshPassword')
    )
      return c.json(stale, 409);
    const sshPassword = 'sshPassword' in input ? input.sshPassword : undefined;
    if (sshPassword !== undefined && !validPassword(sshPassword, review))
      return c.json({ error: '请检查使用密码的主机和 SSH 登录密码。' }, 400);

    const candidate = previews.consume(review);
    if (!candidate) return c.json(stale, 409);
    const job: Job = {
      ...review,
      started: Date.now(),
      status: 'running',
      events: [],
      rows: [],
    };
    current = { job, output: createOutput() };
    publish({ job });
    const done = execute(config, candidate, current, publish, sshPassword);
    onRun?.(done);
    return c.json({ id: job.id }, 202);
  });

  api.get('/output/:id', (c) => {
    if (!current || current.job.id !== c.req.param('id')) return c.body(null, 404);
    c.header('Content-Type', 'text/plain; charset=utf-8');
    if (current.output.truncated) c.header('X-InfraHub-Truncated', '1');
    return c.body(current.output.stream());
  });

  api.get('/events', (c) => {
    return streamSSE(c, async (stream) => {
      const send = (data: string) => {
        void stream.writeSSE({ data });
      };
      listeners.add(send);
      stopWatching ??= watchInputs(config, changed);
      await new Promise<void>((resolve) => {
        stream.onAbort(resolve);
        send(JSON.stringify({ job: current?.job ?? null }));
      });
      listeners.delete(send);
      if (listeners.size === 0) {
        stopWatching();
        stopWatching = undefined;
        notifiedInputs = undefined;
      }
    });
  });
  return { api, running, changed };
}
