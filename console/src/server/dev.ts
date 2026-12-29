import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { createServer } from 'vite';
import { createApp } from './app.ts';

export async function startDev(host: string, port: number, config?: string) {
  const root = resolve(import.meta.dirname, '../..');
  let active: Promise<void> | undefined;
  const app = createApp({
    config: config ?? resolve(root, '../infra/.examples/infra.yml'),
    port,
    onRun(done) {
      active = done
        .catch(() => {})
        .finally(() => {
          active = undefined;
        });
    },
  });
  const api = getRequestListener(app.fetch, { overrideGlobalObjects: false });
  const server = await createServer({
    root,
    // The bundled config is a transient module whose deletion would retrigger node --watch.
    configLoader: 'native',
    server: {
      host,
      port,
      strictPort: true,
      cors: false,
      // Allow only browser sources. Even console/node_modules links to the private infra workspace.
      fs: {
        allow: ['index.html', 'src/client', 'src/shared', 'node_modules/.vite'].map((path) =>
          resolve(root, path),
        ),
      },
    },
    plugins: [
      {
        name: 'console-api',
        closeBundle: () => app.closeTunnels(),
        configureServer(vite) {
          vite.middlewares.use((req, res, next) => {
            if (req.url?.startsWith('/api/')) return api(req, res);
            next();
          });
        },
      },
    ],
  });
  await server.listen();

  // Node watch waits for this process to exit. Never abandon an Ansible job on a source edit.
  async function restart() {
    if (active) {
      console.log('后端代码已变更，等待当前任务结束后重启。');
      await active;
    }
    const timeout = setTimeout(() => process.exit(1), 5000);
    await app.closeTunnels();
    clearTimeout(timeout);
    await server.close();
  }
  process.once('SIGUSR2', () => {
    void restart().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
  return app;
}
