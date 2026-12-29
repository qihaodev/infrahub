import type { ValidationIssue } from './issues.ts';
import type { Instance } from './declaration.ts';

export function dependencyProblems(
  targets: ReadonlyMap<string, readonly Instance[]>,
): ValidationIssue[] {
  const problems: ValidationIssue[] = [];
  const instances = new Map<string, { dependencies: Instance['dependencies']; path: string[] }>();
  for (const [target, bindings] of targets) {
    for (const [index, { name, dependencies }] of bindings.entries()) {
      instances.set(`${name}@${target}`, {
        dependencies,
        path: ['targets', target, String(index), name],
      });
    }
  }
  for (const { dependencies, path } of instances.values()) {
    for (const [role, reference] of Object.entries(dependencies)) {
      if (!instances.has(reference)) {
        problems.push({
          path: [...path, role],
          message: `${path.join('.')}.${role} references unbound instance ${reference}`,
        });
      }
    }
  }
  if (problems.length) return problems;

  const visited = new Set<string>();
  const chain = new Set<string>();
  function visit(reference: string): void {
    if (visited.has(reference)) return;
    const { dependencies, path } = instances.get(reference)!;
    if (chain.has(reference)) {
      const cycle = [...chain];
      problems.push({
        path,
        message: `Dependency cycle: ${[...cycle.slice(cycle.indexOf(reference)), reference].join(' -> ')}`,
      });
      return;
    }
    chain.add(reference);
    for (const provider of Object.values(dependencies)) visit(provider);
    chain.delete(reference);
    visited.add(reference);
  }
  for (const instance of instances.keys()) visit(instance);
  return problems;
}
