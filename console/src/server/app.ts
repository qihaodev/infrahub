import { resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { backups } from './backups.ts';
import { edits } from './edits.ts';
import { inventory } from './inventory.ts';
import { operations } from './operations.ts';
import { apiAccess, localAccess } from './security.ts';
import { tunnels } from './tunnels.ts';
import { workspaceActions } from './workspace-actions.ts';

const root = resolve(import.meta.dirname, '../../dist');
const defaultConfig = resolve(import.meta.dirname, '../../../infra/infra.yml');

type AppOptions = {
  config?: string;
  port: number;
  onRun?: (done: Promise<void>) => void;
};

export function createApp({ config = defaultConfig, port, onRun }: AppOptions) {
  const app = new Hono();
  app.use('*', localAccess(port));
  app.use('/api/*', apiAccess);
  const tasks = operations(config, onRun);
  const management = tunnels(config);
  app.route('/api', management.api);
  app.route('/api', tasks.api);
  app.route('/api', edits(config, tasks));
  app.route('/api', workspaceActions(config));
  app.route('/api', inventory(config));
  app.route('/api', backups(config));
  app.get('/assets/*', serveStatic({ root }));
  app.get('/', serveStatic({ root, path: 'index.html' }));
  return Object.assign(app, { closeTunnels: management.closeAll });
}
