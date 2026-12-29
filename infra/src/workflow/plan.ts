import { verifiedArchivePath } from '../backup.ts';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ANSIBLE_ROOT, backupDirectory } from '../paths.ts';
import {
  ConfigError,
  loadDeployment,
  selectTargets,
  type Instance,
  type Service,
} from '../config/config.ts';
import type { Command } from './command.ts';

export type Operation =
  | 'check'
  | 'bootstrap'
  | 'deploy'
  | 'backup'
  | 'backup-pull'
  | 'restore'
  | 'restore-check'
  | 'dependency-check';

/** 一次远端执行：infra/ansible/ 下的一份 playbook，加上它需要的变量。 */
export type Stage = {
  operation: Operation;
  playbook: string;
  vars?: {
    infrahub_service: string;
    infrahub_config?: Service['config'];
    infrahub_dependencies?: Record<
      string,
      { service: string; target: string; config: Service['config'] }
    >;
    infrahub_snapshot?: string;
    infrahub_file?: string;
    infrahub_replace?: string;
  };
  download?: { directory: string; output?: string };
};

export type Step = Stage & { targets: readonly string[] };
export type Plan = { targets: readonly string[]; preflight?: Step; steps: Step[] };

export function stageService(stage: Stage) {
  return stage.vars?.infrahub_service;
}

export function stageDependencies(stage: Stage) {
  return Object.values(stage.vars?.infrahub_dependencies ?? {});
}

function check(targets: readonly string[]): Step {
  return { operation: 'check', playbook: 'host/check.yml', targets };
}
function prepare(targets: readonly string[]): Plan {
  return {
    targets,
    preflight: check(targets),
    steps: [{ operation: 'bootstrap', playbook: 'host/docker.yml', targets }],
  };
}

export async function planCommand(command: Command, config: string): Promise<Plan> {
  // 新主机可能尚未声明，退役主机也必须能拉取备份。这两种操作只需要 SSH 别名。
  if (command.kind === 'bootstrap' && command.target !== undefined)
    return prepare([command.target]);
  if (command.kind === 'backup-pull') {
    const targets = [command.instance.target];
    return {
      targets,
      steps: [
        {
          operation: 'backup-pull',
          playbook: 'backup/pull.yml',
          targets,
          download: {
            directory: backupDirectory(command.instance.service, command.instance.target),
            output: command.output && resolve(command.output),
          },
          vars: {
            infrahub_service: command.instance.service,
            ...(command.snapshot && { infrahub_snapshot: command.snapshot }),
          },
        },
      ],
    };
  }
  const deployment = await loadDeployment(config);
  const { services } = deployment;
  switch (command.kind) {
    case 'check':
    case 'deploy': {
      const scope = command.kind === 'check' ? 'hosts' : 'instances';
      const { targets, instances: selected } = selectTargets(deployment, command.filters, scope);
      const plan = prepare(targets);
      if (command.kind === 'check') plan.steps = [];
      // 一次 Playbook 调用共享变量，只有服务和各角色绑定都相同才能合并。
      const groups = Map.groupBy(selected, ({ name, dependencies }) =>
        JSON.stringify([name, Object.entries(dependencies).toSorted()]),
      );
      const byReference = new Map<string, Instance[]>();
      for (const group of groups.values()) {
        for (const instance of group) byReference.set(`${instance.name}@${instance.target}`, group);
      }
      const scheduled = new Set<Instance[]>();
      const external = new Map<string, Step>();
      function schedule(group: Instance[]) {
        if (scheduled.has(group)) return;
        const instance = group[0]!;
        for (const reference of Object.values(instance.dependencies)) {
          const selectedGroup = byReference.get(reference);
          if (selectedGroup) schedule(selectedGroup);
          else if (!external.has(reference)) {
            const [name, target] = reference.split('@') as [string, string];
            const provider = deployment.targets.get(target)!.find((item) => item.name === name)!;
            external.set(reference, serviceStep(provider, services, 'ready'));
          }
        }
        scheduled.add(group);
        if (command.kind === 'deploy')
          plan.steps.push(
            serviceStep(
              instance,
              services,
              'deploy',
              group.map((item) => item.target),
            ),
          );
      }
      for (const group of groups.values()) schedule(group);
      plan.steps.unshift(...external.values());
      return plan;
    }
    case 'bootstrap':
      return prepare(selectTargets(deployment, {}, 'hosts').targets);
    case 'backup':
    case 'restore': {
      const instance = selectTargets(deployment, command.instance).instances[0]!;
      const { target } = instance;
      const step = serviceStep(instance, services, command.kind);
      if (command.kind === 'restore') {
        if (command.replace) step.vars.infrahub_replace = 'true';
        if (command.source.kind === 'select') {
          const destination = serviceStep(instance, services, 'restore-check');
          destination.vars = { ...step.vars };
          return { targets: [target], preflight: destination, steps: [step] };
        }
        if (command.source.kind === 'file') {
          step.vars.infrahub_file = await verifiedArchivePath(command.source.path);
        } else step.vars.infrahub_snapshot = command.source.id;
      }
      return { targets: [target], steps: [step] };
    }
  }
}

function serviceStep(
  instance: Instance,
  services: ReadonlyMap<string, Service>,
  command: 'deploy' | 'backup' | 'restore' | 'restore-check' | 'ready',
  targets: readonly string[] = [instance.target],
) {
  const { name, dependencies } = instance;
  const { use, config } = services.get(name)!;
  const providers: NonNullable<NonNullable<Stage['vars']>['infrahub_dependencies']> = {};
  for (const [role, reference] of Object.entries(command === 'backup' ? {} : dependencies)) {
    const [service, target] = reference.split('@') as [string, string];
    const provider = services.get(service)!;
    providers[role] = { service, target, config: provider.config };
  }
  const playbook = `services/${use}/${command}.yml`;
  if (!existsSync(join(ANSIBLE_ROOT, playbook)))
    throw new ConfigError([
      `infra/ansible/${playbook} does not exist; provide the corresponding service entry first`,
    ]);
  const vars: NonNullable<Stage['vars']> = { infrahub_service: name, infrahub_config: config };
  if (Object.keys(providers).length) vars.infrahub_dependencies = providers;
  const operation: Operation = command === 'ready' ? 'dependency-check' : command;
  return { operation, playbook, targets, vars };
}
