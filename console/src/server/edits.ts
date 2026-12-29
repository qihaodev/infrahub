import {
  WorkspaceEditError,
  getServices,
  initializeWorkspace,
  listHosts,
  listWorkspaceHistory,
  previewWorkspaceRestore,
  restoreWorkspace,
  openInstanceEditor,
  openServiceEditor,
  previewHostChange,
  previewInstanceChange,
  previewServiceChange,
  saveHostChange,
  saveInstanceChange,
  saveServiceChange,
} from '@infrahub/infra';
import { Hono } from 'hono';

type Tasks = { running: () => boolean; changed: () => void };
const invalid = { error: '配置变更请求无效。' };

function hasFields<K extends string>(body: unknown, ...keys: K[]): body is Record<K, unknown> {
  return (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    Object.keys(body).length === keys.length &&
    keys.every((key) => Object.hasOwn(body, key))
  );
}

export function edits(config: string, tasks: Tasks) {
  const api = new Hono();
  api.onError((error, c) => {
    if (error instanceof WorkspaceEditError)
      return c.json({ error: error.message }, error.kind === 'conflict' ? 409 : 422);
    return c.json({ error: '无法处理配置，请检查工作区文件和权限。' }, 500);
  });
  api.post('/workspace/initialize', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!hasFields(body)) return c.json(invalid, 400);
    if (tasks.running()) return c.json({ error: '请在任务结束后初始化工作区。' }, 409);
    initializeWorkspace(config);
    tasks.changed();
    return c.json({ ok: true }, 201);
  });
  api.get('/history', (c) => c.json(listWorkspaceHistory(config)));
  api.get('/hosts', (c) => c.json(listHosts(config)));
  api.get('/instances', (c) => c.json(openInstanceEditor(config)));
  api.post('/services/open', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    let name: string | undefined;
    if (hasFields(body, 'name') && typeof body.name === 'string') name = body.name;
    else if (!hasFields(body)) return c.json(invalid, 400);
    return c.json({ ...openServiceEditor(name, config), definitions: getServices() });
  });

  function changes<Change>(
    path: string,
    preview: (change: Change, revision: string, config: string) => object,
    save: (change: Change, revision: string, config: string) => { warning?: string },
  ) {
    api.post(`${path}/:action{preview|save}`, async (c) => {
      const body: unknown = await c.req.json().catch(() => null);
      if (
        !hasFields(body, 'change', 'revision') ||
        typeof body.revision !== 'string' ||
        !body.revision.trim()
      )
        return c.json(invalid, 400);
      // Both Infra calls validate the input and revision synchronously, before another task can start.
      if (tasks.running())
        return c.json({ error: '已有任务正在执行，请在任务结束后修改配置。' }, 409);
      const change = body.change as Change;
      if (c.req.param('action') !== 'save') return c.json(preview(change, body.revision, config));
      const { warning } = save(change, body.revision, config);
      tasks.changed();
      return c.json({ ok: true, warning });
    });
  }
  changes('/history', previewWorkspaceRestore, restoreWorkspace);
  changes('/hosts', previewHostChange, saveHostChange);
  changes('/services', previewServiceChange, saveServiceChange);
  changes('/instances', previewInstanceChange, saveInstanceChange);
  return api;
}
