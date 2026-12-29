import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import { platform } from 'node:os';
import { basename, dirname, extname, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportDeclaration } from '@infrahub/infra';
import { Hono } from 'hono';

function run(command: string, args: string[], env = process.env) {
  return new Promise<string>((accept, reject) => {
    execFile(command, args, { env, timeout: 10_000, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else accept(stdout);
    });
  });
}

async function windowsPath(file: string) {
  const path = (await run('wslpath', ['-w', file])).replace(/\r?\n$/, '');
  const root = /^(?:[a-z]:|\\\\wsl(?:\.localhost|\$)\\[\w.-]+)\\/i.exec(path);
  // Explorer parses switches and environment references even without a command shell.
  if (
    !root ||
    /[\\\p{Cc}"<>:|?*%,]/u.test(file) ||
    /[\p{Cc}"<>:|?*%,/]|[. ]\\/u.test(path.slice(root[0].length)) ||
    win32.basename(path) !== basename(file)
  )
    throw new Error('Invalid Windows path');
  return path;
}

async function launch(file: string, reveal: boolean) {
  if (platform() === 'darwin') return run('/usr/bin/open', [reveal ? '-R' : '-t', file]);
  if (platform() !== 'linux') throw new Error('Unsupported platform');
  if (process.env.WSL_DISTRO_NAME) {
    const path = await windowsPath(file);
    const child = spawn('explorer.exe', [reveal ? win32.dirname(path) : path], {
      detached: true,
      stdio: 'ignore',
    });
    await once(child, 'spawn');
    child.unref();
    return;
  }
  if (reveal) return run('gio', ['open', dirname(file)]);
  // Choose the text editor explicitly rather than letting a launcher interpret executable files.
  const mime = await run('gio', ['mime', 'text/plain'], { ...process.env, LC_ALL: 'C' });
  const editor = /^Default application .*: (\w[\w.-]*\.desktop)$/m.exec(mime)?.[1];
  if (!editor) throw new Error('No text editor');
  return run('gtk-launch', [editor, pathToFileURL(file).href]);
}

export function workspaceActions(config: string) {
  const api = new Hono();
  const file = resolve(config);
  api.post('/workspace/:action{open|reveal|path|export}', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (
      !/^application\/json(?:\s*;|$)/i.test(c.req.header('Content-Type') ?? '') ||
      new URL(c.req.url).search ||
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).length
    )
      return c.json({ error: '工作区请求无效。' }, 400);

    const action = c.req.param('action');
    try {
      if (action === 'export') {
        return c.body(exportDeclaration(file), 200, {
          'Content-Type': 'text/yaml; charset=utf-8',
          'Content-Disposition': 'attachment; filename="infra.yml"',
        });
      }
      if (!lstatSync(file).isFile()) throw new Error('Expected a regular file');
      if (action === 'path') return c.json({ path: file });
      if (action === 'open' && !/^\.ya?ml$/i.test(extname(file)))
        return c.json({ error: '仅支持打开 YAML 文件。' }, 422);
      await launch(file, action === 'reveal');
      return c.json({ ok: true });
    } catch {
      return c.json({ error: '无法处理工作区文件，请检查文件和权限。' }, 422);
    }
  });
  return api;
}
