import { isProxy } from 'node:util/types';
import type { ValidationIssue } from './issues.ts';

// Bound recursive traversal before schema validation can reject deeply nested input.
const MAX_INPUT_NESTING_DEPTH = 128;

// Ajv validates enumerable properties; getters and hidden fields must not disappear during cloning.
export function inputIssue(input: unknown, allowUndefined = false): ValidationIssue | undefined {
  const parents = new Set<object>();
  const checked = new WeakSet<object>();
  function visit(value: unknown, path: string[]): ValidationIssue | undefined {
    const invalid = { path, message: 'Expected plain data with enumerable fields' };
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      Number.isFinite(value)
    )
      return;
    if (value === undefined && allowUndefined) return;
    if (typeof value !== 'object' || isProxy(value) || parents.has(value)) return invalid;
    if (checked.has(value)) return;
    if (path.length >= MAX_INPUT_NESTING_DEPTH)
      return { path, message: 'Input exceeds maximum nesting depth' };
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (
      array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
    )
      return invalid;
    parents.add(value);
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string') return invalid;
      const field = Object.getOwnPropertyDescriptor(value, key)!;
      const child = [...path, key];
      if (!field.enumerable || !('value' in field)) return { ...invalid, path: child };
      const issue = visit(field.value, child);
      if (issue) return issue;
    }
    parents.delete(value);
    checked.add(value);
    return undefined;
  }
  return visit(input, []);
}
