import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { workspaceActions } from '../src/server/workspace-actions.ts';

const processes = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock('node:child_process', () => processes);
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  platform: vi.fn(),
}));

const yaml = `# keep this comment
services:
  monitor: {use: beszel-hub, config: {owner_email: owner@example.org}}
targets:
  one: [monitor]
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-actions-'));
  const file = join(dir, 'my inventory.yml');
  writeFileSync(file, yaml);
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  vi.mocked(platform).mockReturnValue('darwin');
  processes.execFile.mockReset().mockImplementation((_, __, ___, done) => done(null, ''));
  processes.spawn.mockReset();
  function post(action: string, body = '{}', config = file) {
    return workspaceActions(config).request(`/workspace/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
  }
  return { dir, file, post };
}

it('只接受空对象，拒绝请求指定路径', async () => {
  const { post } = setup();
  const rejected = await Promise.all([
    ...['open', 'reveal', 'path', 'export'].map((action) => post(action, '{"path":"other.yml"}')),
    ...['', 'null', '[]', '""'].map((body) => post('open', body)),
  ]);
  for (const response of rejected) expect(response.status).toBe(400);
  expect((await post('open?path=other.yml')).status).toBe(400);
  expect(processes.execFile).not.toHaveBeenCalled();
  expect(processes.spawn).not.toHaveBeenCalled();
});

it('导出当前声明原文，其他操作允许修复无效声明，错误不含文件内容和路径', async () => {
  const { file, post } = setup();
  const result = await post('export');
  expect(result.headers.get('Content-Type')).toMatch(/^text\/yaml/);
  expect(result.headers.get('Content-Disposition')).toMatch(/^attachment;/);
  expect(await result.text()).toBe(yaml);
  writeFileSync(file, 'private: [');
  const failed = await post('export');
  expect(failed.status).toBe(422);
  const message = await failed.text();
  expect(message).not.toContain('private');
  expect(message).not.toContain(file);
  expect(await (await post('path')).json()).toEqual({ path: file });
  expect(await (await post('open')).json()).toEqual({ ok: true });
  expect(await (await post('reveal')).json()).toEqual({ ok: true });
  expect(processes.execFile.mock.calls.map(([cmd, args]) => [cmd, args])).toEqual([
    ['/usr/bin/open', ['-t', file]],
    ['/usr/bin/open', ['-R', file]],
  ]);
});

it('拒绝链接、目录以及打开非 YAML 文件', async () => {
  const { dir, file, post } = setup();
  const link = join(dir, 'link.yml');
  symlinkSync(file, link);
  const rejected = await Promise.all(
    ['open', 'reveal', 'path', 'export'].flatMap((action) =>
      [link, dir].map((config) => post(action, '{}', config)),
    ),
  );
  for (const response of rejected) expect(response.status).toBe(422);
  const script = join(dir, 'file.yml.sh');
  writeFileSync(script, yaml);
  expect((await post('open', '{}', script)).status).toBe(422);
  expect(processes.execFile).not.toHaveBeenCalled();
  expect(processes.spawn).not.toHaveBeenCalled();
});

it('Linux 使用默认文本编辑器而非根据文件内容启动程序', async () => {
  const { file, post } = setup();
  vi.mocked(platform).mockReturnValue('linux');
  vi.stubEnv('WSL_DISTRO_NAME', undefined);
  processes.execFile.mockImplementationOnce((_, __, ___, done) =>
    done(null, 'Default application for text/plain: editor.desktop\n'),
  );
  expect((await post('open')).status).toBe(200);
  expect(processes.execFile.mock.lastCall?.slice(0, 2)).toEqual([
    'gtk-launch',
    ['editor.desktop', pathToFileURL(file).href],
  ]);
});

it('WSL 仅向 Explorer 传递转换后的单个路径，拒绝多行结果', async () => {
  const { post } = setup();
  vi.mocked(platform).mockReturnValue('linux');
  vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
  const path = String.raw`\\wsl.localhost\Ubuntu\tmp\my inventory.yml`;
  processes.execFile.mockImplementationOnce((_, __, ___, done) => done(null, `${path}\n`));
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  processes.spawn.mockImplementation(() => {
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  expect((await post('open')).status).toBe(200);
  expect(processes.spawn).toHaveBeenCalledWith('explorer.exe', [path], expect.any(Object));
  processes.execFile.mockImplementationOnce((_, __, ___, done) => done(null, `C:\\bad\n${path}`));
  expect((await post('reveal')).status).toBe(422);
  expect(processes.spawn).toHaveBeenCalledOnce();
});
