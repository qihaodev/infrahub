export type ValidationIssue = { path: readonly string[]; message: string };

export function pointerPath(pointer: string): string[] {
  return pointer
    .split('/')
    .slice(1)
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

export class WorkspaceEditError extends Error {
  readonly kind: 'conflict' | 'invalid';

  constructor(message: string, kind: 'conflict' | 'invalid' = 'invalid') {
    super(message);
    this.name = 'WorkspaceEditError';
    this.kind = kind;
  }
}

export class ConfigError extends Error {
  readonly issues: readonly ValidationIssue[];

  constructor(problems: readonly (string | ValidationIssue)[], source?: string) {
    const issues = problems.map((p) => (typeof p === 'string' ? { path: [], message: p } : p));
    super(issues.map(({ message }) => (source ? `${source}: ${message}` : message)).join('\n'));
    this.name = 'ConfigError';
    this.issues = issues;
  }
}
