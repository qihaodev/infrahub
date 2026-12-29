import type { InstanceEditor } from '@infrahub/infra';
import { request } from '../../api.ts';
import type { Instance } from '../inventory/inventory.ts';

export type InstanceEdit =
  | { kind: 'add'; target?: string; name?: string }
  | { kind: 'edit' | 'remove'; instance: Instance };

export type Draft = InstanceEditor['instances'][number];

export function sameDependencies(a: Draft['dependencies'], b: Draft['dependencies']) {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([role, provider]) => b[role] === provider)
  );
}

const mismatch = '实例与当前选择不一致，请关闭弹窗并刷新声明。';

export async function openInstance(
  edit: InstanceEdit,
  use: string | undefined,
  signal: AbortSignal,
): Promise<{ editor: InstanceEditor; draft: Draft }> {
  const editor = await request<InstanceEditor>('/instances', undefined, signal);
  const { name, target } = edit.kind === 'add' ? edit : edit.instance;
  if (target !== undefined && !editor.hosts.includes(target)) throw new Error(mismatch);
  if (name !== undefined && !editor.services.some((s) => s.name === name && s.use === use)) {
    throw new Error(mismatch);
  }
  const current = editor.instances.find((item) => item.name === name && item.target === target);
  if (edit.kind === 'add') {
    if (current) throw new Error('该服务已绑定到此主机。');
    return { editor, draft: { name: name ?? '', target: target ?? '', dependencies: {} } };
  }
  // The same name@target may have been rebound since the inventory was loaded.
  if (!current || !sameDependencies(current.dependencies, edit.instance.dependencies)) {
    throw new Error(mismatch);
  }
  return { editor, draft: current };
}
