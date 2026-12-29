import type { Command, Instance, Preview, Row, RunEvent, RunOptions } from '@infrahub/infra';

export type LocalBackup = { id: string; time: string; bytes: number };
export type BackupAction =
  | { kind: 'backup' | 'backup-pull'; instance: Instance }
  | {
      kind: 'restore';
      instance: Instance;
      source: { kind: 'local'; id: string; instance: Instance };
      replace: boolean;
    };
export type Action = Extract<Command, { kind: 'check' | 'bootstrap' | 'deploy' }> | BackupAction;
export type Review = {
  id: string;
  command: Action;
  plan: Preview;
  expires: number;
  dependencies?: string[];
};
export type SshPassword = NonNullable<RunOptions['sshPassword']>;

export function connectionHosts(plan: Preview, dependencies: string[] = []): string[] {
  return [
    ...new Set([
      ...plan.targets,
      ...plan.phases.flatMap((phase) => phase.targets),
      ...dependencies.map((ref) => ref.split('@')[1]!),
    ]),
  ];
}

export const logLimit = 500;
export const outputLimit = 256 * 1024;

export function outputTail(text: string) {
  if (text.length <= outputLimit) return text;
  const start = text.length - outputLimit;
  const first = text.charCodeAt(start);
  // A cut inside a surrogate pair would leave an invalid leading character.
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}

export type Update = { job: Job | null } | { entry: Job['events'][number] } | { changed: true };
export type StageResult = Pick<Row, 'host' | 'operation' | 'service' | 'status' | 'reason'> & {
  pending?: string[];
  changed?: boolean;
  backupId?: string;
  retainedPath?: string;
};
export type StageEvent = Extract<RunEvent, { type: 'started' | 'finished' }>;
export type Job = Review & {
  status: 'running' | 'ok' | 'failed';
  started: number;
  ended?: number;
  downloaded?: number;
  events: { time: number; event: StageEvent }[];
  rows: StageResult[];
  error?: string;
};
