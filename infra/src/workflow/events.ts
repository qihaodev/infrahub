import type { Row } from './execute.ts';
import type { Operation } from './plan.ts';
export type Phase = { operation: Operation; service?: string; targets: readonly string[] };
export type Preview = { targets: readonly string[]; phases: Phase[] };
export type RunEvent =
  | { type: 'planned'; preview: Preview }
  | { type: 'started'; phase: Phase }
  | { type: 'finished'; phase: Phase; status: 'ok' | 'failed' }
  | { type: 'interrupted'; rows: Row[] }
  | { type: 'catalog'; total: number; pending: number }
  | { type: 'download'; bytes: number; directory: string }
  | { type: 'verified'; path: string };
