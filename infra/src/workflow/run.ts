import { resolve } from 'node:path';
import { openHostRun, type HostRunOptions } from '../ansible.ts';
import { ConfigError, sshSnapshot } from '../config/config.ts';
import { DEFAULT_CONFIG } from '../paths.ts';
import { validateCommand, type Command, type Instance } from './command.ts';
import { execute, stageSucceeded, type Row, type RunStage } from './execute.ts';
import { planCommand, stageDependencies, stageService, type Step } from './plan.ts';

import type { Phase, Preview, RunEvent } from './events.ts';
export type RunOptions = {
  config?: string;
  stdio?: 'inherit' | 'ignore';
  askBecomePass?: boolean;
  /** 只向指定的 SSH 别名提供本次登录密码，不用于 sudo。 */
  sshPassword?: HostRunOptions['sshPassword'];
  onEvent?: (event: RunEvent) => void;
  /** 非交互执行时接收 Ansible 原始输出，可能包含敏感信息。 */
  onOutput?: HostRunOptions['onOutput'];
  selectFile?: (instance: Instance, replace: boolean) => Promise<string | undefined>;
};
export type RunResult = { status: 'ok' | 'failed' | 'cancelled'; rows: Row[]; archives: string[] };

function phase(step: Step): Phase {
  return {
    operation: step.operation,
    service: stageService(step),
    targets: [...step.targets],
  };
}
async function prepare(input: Command, config?: string) {
  validateCommand(input);
  const command = structuredClone(input);
  const path = config === undefined ? DEFAULT_CONFIG : resolve(config);
  const plan = await planCommand(command, path);
  const steps = plan.preflight ? [plan.preflight, ...plan.steps] : plan.steps;
  const summary = { targets: [...plan.targets], phases: steps.map(phase) };
  const ssh = sshSnapshot(path);
  function checkSshConfig() {
    if (sshSnapshot(path).identity !== ssh.identity)
      throw new ConfigError([
        'SSH configuration changed during execution; check host state before retrying.',
      ]);
  }
  return { command, plan, summary, sshConfig: ssh.path, checkSshConfig };
}
export async function preview(command: Command, config?: string): Promise<Preview> {
  return (await prepare(command, config)).summary;
}
export async function run(input: Command, options: RunOptions = {}): Promise<RunResult> {
  const { command, plan, summary, sshConfig, checkSshConfig } = await prepare(
    input,
    options.config,
  );
  const select =
    command.kind === 'restore' && command.source.kind === 'select' ? command : undefined;
  const { selectFile, onEvent, onOutput, stdio = 'ignore', askBecomePass = false } = options;
  const sshPassword = options.sshPassword && structuredClone(options.sshPassword);
  if (sshPassword) {
    const hosts = new Set(plan.targets);
    for (const step of plan.steps) {
      for (const host of step.targets) hosts.add(host);
      for (const { target } of stageDependencies(step)) hosts.add(target);
    }
    if (
      stdio === 'inherit' ||
      !sshPassword.hosts.length ||
      sshPassword.hosts.some((host) => !hosts.has(host)) ||
      !sshPassword.password ||
      /[\r\n\0]/.test(sshPassword.password)
    )
      throw new ConfigError([
        'SSH password requires non-interactive execution, hosts in the plan and a single-line password',
      ]);
  }
  if (onOutput && stdio === 'inherit')
    throw new ConfigError(['Cannot capture output with inherited stdio']);
  if (select && !selectFile) throw new ConfigError(['Restore requires a file selector']);
  if (askBecomePass && stdio !== 'inherit')
    throw new ConfigError(['Password prompts require inherited stdio']);
  const archives: string[] = [];
  function emit(event: RunEvent) {
    if (event.type === 'verified') archives.push(event.path);
    onEvent?.(event);
  }
  emit({ type: 'planned', preview: summary });
  const session = await openHostRun({
    sshConfig,
    checkSshConfig,
    sshPassword,
    askBecomePass,
    stdio,
    emit,
    onOutput,
  });
  const runStage: RunStage = async (stage, hosts) => {
    emit({ type: 'started', phase: phase({ ...stage, targets: hosts }) });
    let status: 'ok' | 'failed' = 'failed';
    try {
      const outcome = await session.runStage(stage, hosts);
      if (stageSucceeded(outcome)) status = 'ok';
      return outcome;
    } finally {
      emit({ type: 'finished', phase: phase({ ...stage, targets: hosts }), status });
    }
  };
  try {
    const choose =
      select && selectFile ? () => selectFile(select.instance, select.replace) : undefined;
    const rows = await execute(plan, runStage, choose, (completed) =>
      emit({ type: 'interrupted', rows: completed }),
    );
    if (rows.some((row) => row.reason === 'cancelled'))
      return { status: 'cancelled', rows, archives };
    return { status: rows.every((row) => row.status === 'ok') ? 'ok' : 'failed', rows, archives };
  } finally {
    await session.close();
  }
}
