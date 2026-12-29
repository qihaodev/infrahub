import { accessSync, constants, lstatSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SSH_ALIAS, type Instance, type Service } from './declaration.ts';
import { ConfigError } from './issues.ts';
import { checkWorkspaceEdit } from './workspace-files.ts';
import { parseConfig, resolveConfig } from './validation.ts';
import { DEFAULT_CONFIG } from '../paths.ts';
export { ConfigError } from './issues.ts';

export type { Instance, Service } from './declaration.ts';

export function assertSshAlias(alias: string): void {
  if (!SSH_ALIAS.test(alias)) {
    throw new ConfigError([
      `Invalid SSH alias ${JSON.stringify(alias)}: use an OpenSSH Host name without whitespace or wildcards`,
    ]);
  }
}

type Deployment = {
  services: ReadonlyMap<string, Service>;
  targets: ReadonlyMap<string, readonly Instance[]>;
};

export type TargetRequest = { service?: string; target?: string };

export function findSshConfig(source: string): string | undefined {
  return sshSnapshot(source).path;
}

export function sshSnapshot(source: string) {
  checkWorkspaceEdit(source);
  const path = join(dirname(source), 'ssh_config');
  try {
    // A broken symlink is a misconfigured environment, not a reason to use global SSH settings.
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!entry) return { path: undefined, identity: 'absent' };
    const file = entry.isSymbolicLink() ? statSync(path, { bigint: true }) : entry;
    if (!file.isFile()) throw new Error('Expected a regular file');
    accessSync(path, constants.R_OK);
    return {
      path,
      identity: [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':'),
    };
  } catch (error) {
    throw new ConfigError([`Cannot use SSH configuration ${path}: ${messageOf(error)}`]);
  }
}

export async function loadConfig(source = DEFAULT_CONFIG) {
  let text: string;
  try {
    text = await readFile(source, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ConfigError([
        `Configuration file not found: ${source}`,
        'Copy infra/.examples/infra.yml to that path and edit the targets before running again.',
      ]);
    }
    throw new ConfigError([`Cannot read ${source}: ${messageOf(error)}`]);
  }
  return parseConfig(text, source);
}

export async function loadDeployment(source: string): Promise<Deployment> {
  const result = resolveConfig(await loadConfig(source));
  if (result.issues.length) throw new ConfigError(result.issues, source);
  return result;
}

export function selectTargets(
  deployment: Deployment,
  { service, target }: TargetRequest,
  scope: 'hosts' | 'instances' = 'instances',
) {
  if (target !== undefined) assertSshAlias(target);
  if (service !== undefined && !deployment.services.has(service)) {
    throw new ConfigError([
      `Undeclared service ${service} (declared: ${[...deployment.services.keys()].join(', ')})`,
    ]);
  }
  const targets: string[] = [];
  const instances: Instance[] = [];
  for (const [alias, bindings] of deployment.targets) {
    if (target !== undefined && target !== alias) continue;
    const selected =
      service === undefined ? bindings : bindings.filter((instance) => service === instance.name);
    if (!selected.length && (scope === 'instances' || service !== undefined)) continue;
    targets.push(alias);
    instances.push(...selected);
  }
  if (!targets.length) {
    if (target !== undefined) {
      if (service === undefined && deployment.targets.has(target))
        throw new ConfigError([`Host ${target} has no service instances`]);
      throw new ConfigError([`${service ?? 'Configuration'} does not declare host ${target}`]);
    }
    if (service !== undefined)
      throw new ConfigError([`Service ${service} has no assigned targets`]);
    throw new ConfigError([
      deployment.targets.size ? 'No service instances to deploy' : 'No hosts declared in targets',
    ]);
  }
  return { targets, instances };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
