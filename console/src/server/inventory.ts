import { hash } from 'node:crypto';
import { basename } from 'node:path';
import {
  ConfigError,
  canInitializeWorkspace,
  getServices,
  listInstances,
  loadConfig,
  validateConfig,
} from '@infrahub/infra';
import { Hono } from 'hono';
import { inputIdentity } from './inputs.ts';

const definitions = new Map(getServices().map((service) => [service.use, service]));

export function inventory(config: string) {
  const api = new Hono();
  api.get('/inventory', async (c) => {
    try {
      return c.json(await readInventory(config));
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      if (canInitializeWorkspace(config)) return c.json({ missing: basename(config) }, 404);
      return c.json(inventoryError(error), 422);
    }
  });
  return api;
}

function inventoryError(error: ConfigError) {
  // Invalid YAML keys may themselves contain private data.
  const paths = error.issues
    .map(({ path }) => path.map((key) => (/^[a-zA-Z0-9_.-]+$/.test(key) ? key : '…')).join('.'))
    .filter(Boolean);
  return { error: '无法读取或校验部署声明，请检查文件路径、权限和 YAML 配置。', paths };
}

export async function readDeclaration(config: string) {
  const result = validateConfig(await loadConfig(config));
  if (!result.valid) throw new ConfigError(result.issues);
  return result.value;
}

function workspaceRevision(config: string) {
  try {
    return hash('sha256', inputIdentity(config));
  } catch {
    throw new ConfigError(['Cannot read workspace metadata']);
  }
}

export async function readInventory(config: string) {
  const revision = workspaceRevision(config);
  const declaration = await readDeclaration(config);
  if (revision !== workspaceRevision(config)) throw new ConfigError(['Workspace changed']);
  // Free-form configuration may contain credentials. Only expose declared host ports.
  const services = Object.entries(declaration.services).map(([name, service]) => {
    const { use, description, ports, management } = definitions.get(service.use)!;
    return {
      name,
      use,
      description,
      management: management ? true : undefined,
      ports: ports.flatMap((key) => {
        const value = service.config[key];
        return typeof value === 'number' ? [{ key, value }] : [];
      }),
    };
  });
  const instances = listInstances(declaration);
  return {
    source: basename(config),
    revision,
    hosts: Object.keys(declaration.targets),
    services,
    instances,
  };
}

export type Inventory = Awaited<ReturnType<typeof readInventory>>;
