import { verifiedArchivePath } from '../backup.ts';
import {
  stageDependencies,
  stageService,
  type Operation,
  type Plan,
  type Stage,
  type Step,
} from './plan.ts';

/**
 * 一台主机在一个阶段里的结果，由该阶段的 playbook 回传给控制端临时目录。
 * 只记录操作者需要采取行动的事实：还缺什么、这次有没有写。其余细节留在 Ansible 的输出里。
 */
export type HostResult = {
  host: string;
  pending?: string[];
  changed?: boolean;
  backup?: { id: string; path: string };
};

export type StageOutcome = {
  hosts: readonly string[];
  exitCode: number;
  results: ReadonlyMap<string, HostResult>;
  retained?: ReadonlyMap<string, string>;
};

export function stageSucceeded({ hosts, exitCode, results }: StageOutcome) {
  return exitCode === 0 && hosts.every((host) => results.has(host));
}

export type Row = {
  host: string;
  operation: Operation;
  service?: string;
  status: 'ok' | 'failed' | 'not-run';
  reason?: 'preflight' | 'dependency' | 'host' | 'cancelled';
  result?: HostResult;
  retainedPath?: string;
};
export type RunStage = (stage: Stage, hosts: readonly string[]) => Promise<StageOutcome>;
export async function execute(
  plan: Plan,
  runStage: RunStage,
  chooseFile?: () => Promise<string | undefined>,
  onInterrupted?: (rows: Row[]) => void,
): Promise<Row[]> {
  const rows: Row[] = [];
  try {
    return await executePlan(plan, runStage, chooseFile, rows);
  } catch (error) {
    if (rows.length) onInterrupted?.(rows);
    throw error;
  }
}

async function executePlan(
  plan: Plan,
  runStage: RunStage,
  chooseFile: (() => Promise<string | undefined>) | undefined,
  rows: Row[],
) {
  const failedHosts = new Set<string>();
  const blockedInstances = new Set<string>();
  if (plan.preflight) {
    const checks = await executeStep(plan.preflight, failedHosts, runStage);
    rows.push(...checks);
    if (checks.some((row) => row.status !== 'ok'))
      return rows.concat(plan.steps.flatMap((step) => skippedRows(step, 'preflight')));
  }
  for (const [index, step] of plan.steps.entries()) {
    const service = stageService(step);
    if (service !== undefined && hasBlockedProvider(step, blockedInstances)) {
      rows.push(...skippedRows(step, 'dependency'));
      for (const host of step.targets) blockedInstances.add(`${service}@${host}`);
      continue;
    }
    let current = step;
    if (step.operation === 'restore' && chooseFile && step.vars) {
      // Only prompt after all target checks have passed.
      // eslint-disable-next-line no-await-in-loop
      const file = await chooseFile();
      if (file === undefined)
        return rows.concat(
          plan.steps.slice(index).flatMap((next) => skippedRows(next, 'cancelled')),
        );
      // eslint-disable-next-line no-await-in-loop
      const path = await verifiedArchivePath(file);
      current = { ...step, vars: { ...step.vars, infrahub_file: path } };
    }
    // eslint-disable-next-line no-await-in-loop
    const results = await executeStep(current, failedHosts, runStage);
    rows.push(...results);
    // 外部依赖检查是写入前的全局门槛；写入阶段才按主机或实例隔离失败。
    if (step.operation === 'dependency-check' && results.some((row) => row.status !== 'ok'))
      return rows.concat(
        plan.steps.slice(index + 1).flatMap((next) => skippedRows(next, 'dependency')),
      );
    for (const row of results) {
      if (row.status === 'ok') continue;
      if (row.service) blockedInstances.add(`${row.service}@${row.host}`);
      else failedHosts.add(row.host);
    }
  }
  return rows;
}

function hasBlockedProvider(step: Step, blockedInstances: ReadonlySet<string>) {
  return stageDependencies(step).some(({ service, target }) =>
    blockedInstances.has(`${service}@${target}`),
  );
}

function identity(step: Step, host: string) {
  return { host, operation: step.operation, service: stageService(step) };
}
function skippedRows(step: Step, reason: NonNullable<Row['reason']>): Row[] {
  return step.targets.map((host) => ({ ...identity(step, host), status: 'not-run', reason }));
}
async function executeStep(
  step: Step,
  failedHosts: ReadonlySet<string>,
  runStage: RunStage,
): Promise<Row[]> {
  const active = step.targets.filter((host) => !failedHosts.has(host));
  if (!active.length) return skippedRows(step, 'host');
  const outcome = await runStage(step, active);
  const stageFailed = hasUnattributedFailure(outcome);
  return step.targets.map((host) => {
    const stage = identity(step, host);
    if (failedHosts.has(host)) return { ...stage, status: 'not-run', reason: 'host' };
    const result = outcome.results.get(host);
    return {
      ...stage,
      retainedPath: outcome.retained?.get(host),
      status: result && !stageFailed ? 'ok' : 'failed',
      result,
    };
  });
}
/** 有完整逐机结果但进程仍异常退出时，不能把这一阶段判为成功。 */
function hasUnattributedFailure(outcome: StageOutcome) {
  return outcome.exitCode !== 0 && outcome.hosts.every((host) => outcome.results.has(host));
}
