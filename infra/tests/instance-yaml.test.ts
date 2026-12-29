import { expect, it } from 'vitest';
import { editBinding } from '../src/config/declaration-yaml.ts';
import { parseConfig } from '../src/config/validation.ts';
import { WorkspaceEditError } from '../src/config/workspace-files.ts';

it('按角色修改块式依赖，追加和解绑保留相邻条目、注释和换行', () => {
  const prefix = 'services: {}\r\ntargets:\r\n    001: []\r\n    1:\r\n';
  const entries =
    "        - '001' # 保留\r\n        - 002:\r\n" +
    "            proxy: 'web@old' # 入口\r\n            db: db@a # 数据库\r\n";
  const suffix = '    next: [app]\r\n';
  const text = prefix + entries + suffix;
  const edited = editBinding(text, '1', 1, { '002': { db: 'db@b', proxy: 'web@new' } });
  expect(parseConfig(edited)).toEqual(
    parseConfig(text.replace('web@old', 'web@new').replace('db@a', 'db@b')),
  );
  expect(edited).toMatch(/# 保留.*# 入口.*# 数据库/s);
  expect(edited).not.toMatch(/(?<!\r)\n/);
  const added = editBinding(text, '1', -1, 'client');
  expect(parseConfig(added).targets['1']?.[2]).toBe('client');
  expect(parseConfig(editBinding(added, '1', 2, undefined))).toEqual(parseConfig(text));
});

it('流式增改保留行尾注释，解绑最后一项得到空序列', () => {
  const text = 'services: {}\ntargets: {edge: [app,], next: []} # 保留';
  const added = editBinding(text, 'edge', -1, { client: { server: 's@a' } });
  const edited = editBinding(added, 'edge', 1, { client: { server: 's@b' } });
  expect(parseConfig(edited).targets.edge).toEqual(['app', { client: { server: 's@b' } }]);
  expect(edited).toContain('# 保留');
  expect(parseConfig(editBinding(edited, 'edge', 1, undefined))).toEqual(parseConfig(text));
  expect(parseConfig(editBinding(text, 'edge', 0, undefined)).targets.edge).toEqual([]);
});

it('块式最后解绑保留主机备注，拒绝丢失内部注释或改动锚点', () => {
  const prefix = 'targets:\n  edge: # 主机\n';
  const empty = editBinding(prefix + '    - app\n', 'edge', 0, undefined);
  expect(empty).toContain('# 主机');
  expect(parseConfig('services: {}\n' + empty).targets.edge).toEqual([]);
  const flow = 'targets:\n  edge: [app, client # 客户端\n  ]';
  expect(() => editBinding(flow, 'edge', 1, undefined)).toThrow(WorkspaceEditError);
  const commented = prefix + '    - client: # 依赖\n        server: s@a\n';
  expect(() => editBinding(commented, 'edge', 0, undefined)).toThrow(WorkspaceEditError);
  const anchored = prefix + '    - client: {server: &private s@a}\n';
  expect(() => editBinding(anchored, 'edge', 0, { client: { server: 's@b' } })).toThrow(
    WorkspaceEditError,
  );
});
