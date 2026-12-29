import { expect, it } from 'vitest';
import { editService } from '../src/config/declaration-yaml.ts';
import { parseConfig } from '../src/config/validation.ts';
import { WorkspaceEditError } from '../src/config/workspace-files.ts';

const web = { use: 'caddy', config: { caddyfile: ':80 {\n  # site\n  respond "ok"\n}\n' } };

it('从空流式映射增改服务，移除最后一项后保留空映射及注释', () => {
  const text = 'services: {} # 服务\ntargets: {}\n';
  const added = editService(text, '001', web);
  expect(parseConfig(added).services).toEqual({ '001': web });
  const edited = editService(added, '001', { use: 'caddy', config: {} });
  expect(parseConfig(edited).services).toEqual({ '001': { use: 'caddy' } });
  const empty = editService(edited, '001', undefined);
  expect(parseConfig(empty)).toEqual(parseConfig(text));
  expect(empty).toContain('# 服务');
});

it('块式编辑区分数字样式键，保留多行内容、相邻声明、注释和换行', () => {
  const prefix = 'services:\r\n  001: {use: caddy} # 原样\r\n  1: # 站点\r\n';
  const suffix = '# 主机\r\ntargets: {edge: ["1"]}\r\n';
  const text = prefix + '    use: caddy\r\n    config: {caddyfile: old}\r\n' + suffix;
  const edited = editService(text, '1', web);
  expect(edited).toMatch(/# 原样.*# 站点.*# 主机/s);
  expect(parseConfig(edited).targets).toEqual({ edge: ['1'] });
  expect(edited).not.toMatch(/(?<!\r)\n/);
  expect(parseConfig(edited).services).toEqual({ '001': { use: 'caddy' }, '1': web });
  const updated = { use: 'caddy', config: { caddyfile: 'first\nsecond' } };
  expect(parseConfig(editService(edited, '1', updated)).services['1']).toEqual(updated);
});

it('追加 frpc 列表只写输入字段，移除后保留其他服务及注释', () => {
  const text = "services:\n    web: {use: 'caddy'} # 保留\ntargets: {}\n";
  const proxy = { name: '001', local_port: 80, remote_port: 18000 };
  const client = {
    use: 'frpc',
    config: { proxies: [proxy, { ...proxy, name: '002', remote_port: 18001 }] },
  };
  const added = editService(text, 'client', client);
  expect(parseConfig(added).services.client).toEqual(client);
  const removed = editService(added, 'client', undefined);
  expect(parseConfig(removed)).toEqual(parseConfig(text));
  expect(removed).toContain('# 保留');
});

it('移除块式最后一项保留段落注释，不将 Caddyfile 中的 # 误判为 YAML 注释', () => {
  const text = `services: # 服务
  web:
    use: caddy
    config:
      caddyfile: |
        # site
targets: {}
`;
  const removed = editService(text, 'web', undefined);
  expect(parseConfig(removed).services).toEqual({});
  expect(removed).toContain('# 服务');
  expect(removed).not.toContain('# site');
});

it('修改带注释的配置时保留备注和下一项缩进，拒绝会丢失注释的整段删除', () => {
  const text =
    'services:\n  web:\n    use: caddy\n    config:\n      caddyfile: old # private\n      # retained\n\n  next: {use: frps}\ntargets: {}\n';
  const updated = editService(text, 'web', web);
  expect(parseConfig(updated).services.web).toEqual(web);
  expect(updated).toContain('# private');
  expect(updated).toContain('# retained');
  expect(parseConfig(updated).services.next).toEqual({ use: 'frps' });
  expect(() => editService(text, 'web', undefined)).toThrow(WorkspaceEditError);
});

it('拒绝修改或删除含锚点的配置且不回显原文', () => {
  const text =
    'services:\n  web:\n    use: caddy\n    config:\n      caddyfile: &private old\ntargets: {}\n';
  const edit = () => editService(text, 'web', web);
  expect(edit).toThrow(WorkspaceEditError);
  expect(edit).not.toThrow(/private/);
  expect(() => editService(text, 'web', undefined)).toThrow(WorkspaceEditError);
});
