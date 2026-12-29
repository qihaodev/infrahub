import { Ajv } from 'ajv';
import { Type, type Static, type TObject, type TProperties } from 'typebox';
import type { Instance, Service } from '../config/declaration.ts';
import { pointerPath, type ValidationIssue } from '../config/issues.ts';

const ajv = new Ajv({ allErrors: true, ownProperties: true, useDefaults: true });

export type ServiceDefinition = {
  readonly use: string;
  readonly description: string;
  readonly config: TObject;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly ports: readonly string[];
  readonly management?: { port: string; path: string };
};

export type ServiceContract = Omit<ServiceDefinition, 'use'> & {
  validate(name: string, config: Service['config']): ValidationIssue[];
  validatePeers?(config: Service['config'], peers: readonly Service['config'][]): ValidationIssue[];
};

export function defineService<
  P extends TProperties,
  Port extends keyof P & string = never,
>(options: {
  description: string;
  config: P;
  ports?: Port[];
  management?: { port: NoInfer<Port>; path: string };
  dependencies?: Record<string, string>;
  validate?: (name: string, config: Static<TObject<P>>) => ValidationIssue[];
  validatePeers?: (
    config: Static<TObject<P>>,
    peers: readonly Static<TObject<P>>[],
  ) => ValidationIssue[];
}): ServiceContract {
  const schema = Type.Object(options.config, { additionalProperties: false });
  const validate = ajv.compile<Static<typeof schema>>(schema);
  return {
    description: options.description,
    config: schema,
    dependencies: options.dependencies ?? {},
    ports: options.ports ?? [],
    management: options.management,
    // The resolver supplies only successful validations from this same contract.
    validatePeers: options.validatePeers as ServiceContract['validatePeers'],
    validate(name, config) {
      if (validate(config)) return options.validate?.(name, config) ?? [];
      return (validate.errors ?? []).map(({ keyword, instancePath, params, message }) => {
        const path = pointerPath(instancePath);
        const field = ['config', ...path].join('.');
        if (keyword === 'additionalProperties')
          return {
            path: [...path, params.additionalProperty],
            message: `${field}: unknown field ${params.additionalProperty}`,
          };
        if (keyword === 'required') path.push(params.missingProperty);
        return { path, message: `${field} ${message}` };
      });
    },
  };
}

export function resolveServices(
  services: ReadonlyMap<string, Service>,
  contracts: ReadonlyMap<string, ServiceContract>,
  targets: ReadonlyMap<string, readonly Instance[]> = new Map(),
) {
  const issues: ValidationIssue[] = [];
  const resolved = new Map<string, Service>();
  const valid = new Map<string, Service>();
  for (const [name, service] of services) {
    const contract = contracts.get(service.use);
    const report = (path: string[], message: string) =>
      issues.push({ path: ['services', name, ...path], message: `services.${name}${message}` });
    if (!contract) {
      report(['use'], `.use: unknown implementation ${service.use}`);
      continue;
    }
    // Ajv applies defaults in place; YAML aliases may share the original object.
    const config = structuredClone(service.config);
    const errors = contract.validate(name, config);
    for (const issue of errors) report(['config', ...issue.path], `: ${issue.message}`);
    const result = { use: service.use, config };
    resolved.set(name, result);
    if (!errors.length) valid.set(name, result);
  }
  for (const [host, instances] of targets) {
    const portOwnersOnHost = new Map<number, string>();
    for (const [index, instance] of instances.entries()) {
      const service = resolved.get(instance.name);
      if (!service) continue;
      const contract = contracts.get(service.use)!;
      const target = { host, index, instance, service, contract };
      issues.push(...validateDependencyRoles(target, services));
      issues.push(...validateHostPeers(target, instances, valid));
      issues.push(...validatePortConflicts(target, portOwnersOnHost));
    }
  }
  return { services: resolved, issues };
}

type ResolvedInstance = {
  host: string;
  index: number;
  instance: Instance;
  service: Service;
  contract: ServiceContract;
};

function validateDependencyRoles(
  target: ResolvedInstance,
  services: ReadonlyMap<string, Service>,
): ValidationIssue[] {
  const { host, index, instance, service, contract } = target;
  const { name, dependencies } = instance;
  const issues: ValidationIssue[] = [];
  const report = (role: string, detail: string) => {
    const path = ['targets', host, String(index), name, role];
    issues.push({ path, message: `${path.join('.')}${detail}` });
  };
  for (const role of Object.keys(dependencies)) {
    if (!Object.hasOwn(contract.dependencies, role))
      report(role, `: unknown role for ${service.use}`);
  }
  for (const [role, expected] of Object.entries(contract.dependencies)) {
    if (!Object.hasOwn(dependencies, role)) {
      report(role, ' is required');
      continue;
    }
    const reference = dependencies[role]!;
    const provider = reference.split('@')[0]!;
    if (services.get(provider)?.use !== expected)
      report(role, `: ${reference} must use ${expected}`);
  }
  return issues;
}

function validateHostPeers(
  target: ResolvedInstance,
  instances: readonly Instance[],
  valid: ReadonlyMap<string, Service>,
): ValidationIssue[] {
  const { host, service, contract } = target;
  const { name } = target.instance;
  if (!contract.validatePeers || !valid.has(name)) return [];
  const peers = instances.flatMap((instance) => {
    const peer = valid.get(instance.name);
    return peer?.use === service.use && instance.name !== name ? [peer.config] : [];
  });
  return contract.validatePeers(service.config, peers).map((issue) => ({
    path: ['services', name, 'config', ...issue.path],
    message: `${host}: ${name}: ${issue.message}`,
  }));
}

function validatePortConflicts(
  target: ResolvedInstance,
  portOwnersOnHost: Map<number, string>,
): ValidationIssue[] {
  const { host, service, contract } = target;
  const { name } = target.instance;
  const issues: ValidationIssue[] = [];
  for (const key of contract.ports) {
    const port = service.config[key];
    if (typeof port !== 'number') continue;
    const owner = portOwnersOnHost.get(port);
    if (owner)
      issues.push({
        path: ['services', name, 'config', key],
        message: `${host}: port ${port} conflicts between ${owner} and ${name}.${key}`,
      });
    portOwnersOnHost.set(port, `${name}.${key}`);
  }
  return issues;
}
