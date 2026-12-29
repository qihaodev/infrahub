import type { ServiceChange, ServiceDefinition, ServicePreview } from '@infrahub/infra';
import { request } from '../../api.ts';

export type ServiceEdit = { kind: 'add' } | { kind: 'edit' | 'remove'; name: string; use: string };

type Editor = {
  revision: string;
  definitions: readonly ServiceDefinition[];
  service?: { name: string; use: string; config: Record<string, unknown> };
};

export type Draft = Omit<Editor, 'service'> & {
  use: string;
  customName?: string;
  config: Record<string, unknown>;
};

const mismatch = '服务与当前选择不一致，请关闭弹窗并刷新声明。';

export async function openService(edit: ServiceEdit, signal: AbortSignal): Promise<Draft> {
  const body = edit.kind === 'edit' ? { name: edit.name } : {};
  const { revision, definitions, service } = await request<Editor>('/services/open', body, signal);
  if (edit.kind === 'edit') {
    if (service?.name !== edit.name || service.use !== edit.use) throw new Error(mismatch);
    return { revision, definitions, use: edit.use, config: service.config };
  }
  const use = edit.kind === 'remove' ? edit.use : (definitions[0]?.use ?? '');
  return { revision, definitions, use, config: {} };
}

export function serviceChange(edit: ServiceEdit, draft?: Draft): ServiceChange {
  if (edit.kind === 'remove') return { kind: 'remove', name: edit.name };
  if (!draft) throw new Error(mismatch);
  const { use, customName, config } = draft;
  const name = edit.kind === 'add' ? (customName ?? use).trim() : edit.name;
  return { kind: edit.kind, name, use, config };
}

export function checkRemoval(review: ServicePreview, use: string) {
  // Removal sends only a name: a stale card may now refer to a different implementation.
  if (review.use !== use) throw new Error(mismatch);
  if (review.targets.length) throw new Error('移除前需先解绑实例。');
}
