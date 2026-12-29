import { isAlias, isScalar, parseDocument, stringify, visit } from 'yaml';
import { inputIssue } from './plain-data.ts';
import { resolveServices } from '../services/contract.ts';
import { contracts } from '../services/registry.ts';
import {
  SSH_ALIAS,
  declarationProblems,
  validateDeclaration,
  type Declaration,
  type Service,
  type Instance,
} from './declaration.ts';
import { dependencyProblems } from './dependencies.ts';
import { ConfigError, type ValidationIssue } from './issues.ts';

export type ResolvedConfig = { services: Record<string, Service>; targets: Declaration['targets'] };
export type ValidationResult =
  | { valid: true; value: ResolvedConfig }
  | { valid: false; issues: readonly ValidationIssue[] };

export function parseConfig(text: string, source = 'infra.yml'): Declaration {
  let document: unknown;
  try {
    // Preserve keys such as 001 without disabling string anchors (YAML stringKeys rejects aliases).
    const yaml = parseDocument(text, { prettyErrors: false, uniqueKeys: false });
    if (yaml.errors.length) throw yaml.errors[0];
    visit(yaml, {
      Map(_, node) {
        const names = new Set<string>();
        for (const { key } of node.items) {
          const scalar = isAlias(key) ? key.resolve(yaml) : key;
          if (!isScalar(scalar)) throw new Error('Expected scalar mapping key');
          if (typeof scalar.value !== 'string') {
            if (isAlias(key) || scalar.tag || !scalar.source)
              throw new Error('Expected string key');
            scalar.value = scalar.source;
          }
          const name = String(scalar.value);
          if (names.has(name)) throw new Error('Map keys must be unique');
          names.add(name);
        }
      },
    });
    document = yaml.toJS();
  } catch (error) {
    throw new ConfigError(
      [`Invalid YAML: ${error instanceof Error ? error.message : String(error)}`],
      source,
    );
  }
  if (!validateDeclaration(document))
    throw new ConfigError(declarationProblems(validateDeclaration.errors ?? [], document), source);
  return document;
}

export function serializeConfig(document: Declaration): string {
  const result = validateConfig(document);
  if (!result.valid) throw new ConfigError(result.issues);
  return stringify(document);
}

function targetInstances(target: string, entries: Declaration['targets'][string]): Instance[] {
  return entries.map((entry) => {
    const [name, dependencies] =
      typeof entry === 'string' ? ([entry, {}] as const) : Object.entries(entry)[0]!;
    return { name, target, dependencies };
  });
}

/** 展开已解析声明中的实例，保留显式依赖和声明顺序。 */
export function listInstances({ targets }: Pick<Declaration, 'targets'>) {
  return Object.entries(targets).flatMap(([target, entries]) => targetInstances(target, entries));
}

export function bindings(document: Declaration) {
  const services = new Map<string, Service>();
  for (const [name, { use, config = {} }] of Object.entries(document.services)) {
    services.set(name, { use, config });
  }
  const targets = new Map<string, Instance[]>();
  const issues: ValidationIssue[] = [];
  for (const [alias, entries] of Object.entries(document.targets)) {
    if (!SSH_ALIAS.test(alias))
      issues.push({
        path: ['targets', alias],
        message: `Invalid SSH alias ${JSON.stringify(alias)}`,
      });
    const names = new Set<string>();
    const instances = targetInstances(alias, entries);
    for (const [index, { name }] of instances.entries()) {
      const path = ['targets', alias, String(index)];
      if (names.has(name))
        issues.push({ path, message: `targets.${alias} declares ${name} more than once` });
      names.add(name);
      if (!services.has(name))
        issues.push({
          path,
          message: `targets.${alias} references undeclared service ${JSON.stringify(name)}`,
        });
    }
    targets.set(alias, instances);
  }
  issues.push(...dependencyProblems(targets));
  return { services, targets, issues };
}

export function validateConfig(input: unknown): ValidationResult {
  const issue = inputIssue(input);
  if (issue) return { valid: false, issues: [issue] };
  if (!validateDeclaration(input))
    return { valid: false, issues: declarationProblems(validateDeclaration.errors ?? [], input) };
  const resolved = resolveConfig(input);
  if (resolved.issues.length) return { valid: false, issues: resolved.issues };
  return {
    valid: true,
    value: {
      services: Object.fromEntries(resolved.services),
      targets: structuredClone(input.targets),
    },
  };
}

export function resolveConfig(document: Declaration) {
  const deployment = bindings(document);
  if (deployment.issues.length) return deployment;
  const { services, targets } = deployment;
  return { ...resolveServices(services, contracts, targets), targets };
}
