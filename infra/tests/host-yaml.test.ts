import { expect, it } from 'vitest';
import { WorkspaceEditError } from '../src/config/workspace-files.ts';
import { editTargets } from '../src/config/declaration-yaml.ts';
import { parseConfig } from '../src/config/validation.ts';

it('追加和移除主机保留已有绑定、注释、换行和后面的业务配置', () => {
  const text =
    'targets: # 主机\r\n    edge: [app] # 保留\r\n' +
    "# 服务\r\nservices: {app: {use: api, config: {code: '001'}}}\r\n";
  const added = editTargets(text, 'web', 'add');
  expect(parseConfig(added).targets).toEqual({ edge: ['app'], web: [] });
  const removed = editTargets(added, 'web', 'remove');
  expect(parseConfig(removed)).toEqual(parseConfig(text));
  expect(removed).toMatch(/# 主机.*# 保留.*# 服务/s);
  expect(removed).not.toMatch(/(?<!\r)\n/);
});

it('流式映射按原键名区分数字样式和引号字符串', () => {
  const text = "{services: {}, targets: {001: [], 1: [], 'true': [],}} # 保留";
  const removed = editTargets(text, '1', 'remove');
  expect(parseConfig(removed).targets).toEqual({ '001': [], true: [] });
  expect(removed).toContain('# 保留');
  const added = editTargets(removed, '1', 'add');
  expect(parseConfig(added)).toEqual(parseConfig(text));
});

it('拒绝会丢失流式条目备注的删除', () => {
  const text = 'services: {}\ntargets: {old: [], # 保留\n  next: []}\n';
  expect(() => editTargets(text, 'old', 'remove')).toThrow(WorkspaceEditError);
});

it('移除块式最后一项后保留空映射及注释，仍可添加数字样式别名', () => {
  const text = 'services: {}\ntargets: # 主机\n  web: []\n';
  const empty = editTargets(text, 'web', 'remove');
  expect(parseConfig(empty).targets).toEqual({});
  expect(empty).toContain('# 主机');
  const added = editTargets(empty, '001', 'add');
  expect(parseConfig(added).targets).toEqual({ '001': [] });
});

it('拒绝修改引用到其他段的映射，错误不泄露原文', () => {
  const text = 'services: &private {}\ntargets: *private\n';
  const add = () => editTargets(text, 'web', 'add');
  expect(add).toThrow(WorkspaceEditError);
  expect(add).not.toThrow(/private/);
});
