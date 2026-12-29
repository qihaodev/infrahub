import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';

const { values } = parseArgs({
  options: {
    config: { type: 'string' },
    port: { type: 'string' },
    dev: { type: 'boolean' },
    'no-open': { type: 'boolean' },
  },
});
const port = Number(values.port ?? (values.dev ? 5173 : 4317));
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid --port');
const config = values.config === undefined ? undefined : resolve(values.config);
const hostname = '127.0.0.1';
const url = `http://localhost:${port}`;

let closeTunnels: () => Promise<void>;
if (values.dev) {
  const { startDev } = await import('./dev.ts');
  const app = await startDev(hostname, port, config);
  closeTunnels = app.closeTunnels;
  console.log(`InfraHub Console (dev)  ${url}`);
} else {
  const app = createApp({ config, port });
  closeTunnels = app.closeTunnels;
  const server = serve({ fetch: app.fetch, hostname, port }, () => {
    console.log(`InfraHub Console  ${url}`);
    if (!values['no-open']) openBrowser(url);
  });
  server.once('close', closeTunnels);
  server.once('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE') throw error;
    const alternative = port === 4318 ? 4319 : 4318;
    console.error(
      `端口 ${port} 已被占用。请先关闭旧进程，或运行 pnpm console --port ${alternative}。`,
    );
    process.exitCode = 1;
  });
}

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, function stop() {
    if (stopping) return;
    stopping = true;
    const timeout = setTimeout(() => process.exit(1), 5000);
    function finish() {
      clearTimeout(timeout);
      process.off(signal, stop);
      process.kill(process.pid, signal);
    }
    void closeTunnels().then(finish, finish);
  });
}

function openBrowser(address: string) {
  const command =
    process.platform === 'darwin'
      ? 'open'
      : process.env.WSL_DISTRO_NAME
        ? 'explorer.exe'
        : 'xdg-open';
  const child = spawn(command, [address], { detached: true, stdio: 'ignore' });
  child.once('error', () => console.warn(`请手动打开 ${address}`));
  child.unref();
}
