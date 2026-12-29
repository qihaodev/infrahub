import { queryOptions } from '@tanstack/react-query';
import type { Inventory } from '../../../server/inventory.ts';

export type Service = Inventory['services'][number];
export type Instance = Inventory['instances'][number];

export function reference(instance: Instance) {
  return `${instance.name}@${instance.target}`;
}

function indexInventory(data: Inventory) {
  const dependencies = data.instances.flatMap((consumer) =>
    Object.entries(consumer.dependencies).map(([role, provider]) => ({ consumer, role, provider })),
  );
  return {
    ...data,
    dependencies,
    byName: new Map(data.services.map((service) => [service.name, service])),
    byReference: new Map(data.instances.map((instance) => [reference(instance), instance])),
  };
}

export type Model = ReturnType<typeof indexInventory>;

export class MissingDeclaration extends Error {
  readonly source: string;
  constructor(source: string) {
    super(`找不到部署声明 ${source}。`);
    this.source = source;
  }
}

async function loadInventory({ signal }: { signal: AbortSignal }): Promise<Inventory> {
  const response = await fetch('/api/inventory', { headers: { 'X-InfraHub': 'console' }, signal });
  if (response.status === 404) {
    const body = await response.json().catch(() => null);
    if (typeof body?.missing === 'string') throw new MissingDeclaration(body.missing);
  }
  if (response.status === 422) {
    const { error, paths }: { error: string; paths: string[] } = await response.json();
    throw new Error([error, ...paths].join('\n'));
  }
  if (!response.ok) throw new Error('请检查本地 Console 是否仍在运行。');
  return response.json();
}

export const inventoryQuery = queryOptions({
  queryKey: ['inventory'],
  queryFn: loadInventory,
  select: indexInventory,
  // Load after the event stream starts watching files, or on explicit refresh.
  enabled: false,
  // The console runs on loopback even when the browser reports no network.
  networkMode: 'always',
  retry: false,
});
