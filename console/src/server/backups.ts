import { listBackups, validateCommand, type Command, type Instance } from '@infrahub/infra';
import { Hono } from 'hono';
import type { Action, LocalBackup } from '../shared/operations.ts';
import { backupIdentity } from './inputs.ts';
import { readInventory, type Inventory } from './inventory.ts';

// CLI can pull from retired aliases. Console only operates on current bindings.
function boundInstance({ instances, services }: Inventory, { service, target }: Instance) {
  const binding = instances.find((item) => item.name === service && item.target === target);
  const definition = services.find((item) => item.name === service);
  if (!binding || !definition) throw new Error('Unknown instance');
  return { use: definition.use, dependencies: binding.dependencies };
}

export function backups(config: string) {
  return new Hono().get('/backups', async (c) => {
    const { service, target } = c.req.query();
    if (!service || !target) return c.json({ error: '请选择实例。' }, 400);
    try {
      const instance = { service, target };
      boundInstance(await readInventory(config), instance);
      const items = await listBackups(instance);
      return c.json(items.map(({ id, time, bytes }): LocalBackup => ({ id, time, bytes })));
    } catch {
      return c.json({ error: '无法读取本地备份，请检查实例绑定和目录权限。' }, 422);
    }
  });
}

export type Prepared = {
  command: Command;
  dependencies?: string[];
  archive?: { path: string; identity: string };
};

export async function prepareAction(action: Action, config: string): Promise<Prepared> {
  if (action.kind === 'backup-pull') {
    validateCommand(action);
    boundInstance(await readInventory(config), action.instance);
  }
  if (action.kind !== 'restore') return { command: action };

  // Validate the full envelope before looking up files. Never accept a browser-supplied path.
  validateCommand({ ...action, source: { kind: 'snapshot', id: action.source.id } });
  validateCommand({ kind: 'backup-pull', instance: action.source.instance });
  const inventory = await readInventory(config);
  const source = boundInstance(inventory, action.source.instance);
  const destination = boundInstance(inventory, action.instance);
  if (source.use !== destination.use) throw new Error('Incompatible services');
  const snapshots = await listBackups(action.source.instance);
  const archive = snapshots.find((item) => item.id === action.source.id);
  if (!archive) throw new Error('Unknown local snapshot');
  return {
    command: { ...action, source: { kind: 'file', path: archive.path } },
    dependencies: Object.values(destination.dependencies),
    archive: { path: archive.path, identity: backupIdentity(archive.path) },
  };
}
