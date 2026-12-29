import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openInstanceEditor,
  parseConfig,
  previewInstanceChange,
  saveInstanceChange,
  type InstanceChange,
} from '@infrahub/infra';
import { expect, it, onTestFinished } from 'vitest';

const declaration = `services:
  relay: {use: frps, config: {allow_ports: [18000]}}
  spare: {use: frps, config: {allow_ports: [19000]}}
  client: {use: frpc, config: {proxies: [{name: web, local_port: 80, remote_port: 18000}]}}
targets:
  east: [relay]
  west: [relay, {client: {server: relay@east}}]
  north: []
`;

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-instances-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'infra.yml');
  writeFileSync(config, declaration);
  return config;
}

const addSpare: InstanceChange = { kind: 'add', name: 'spare', target: 'north', dependencies: {} };
const addClient: InstanceChange = {
  kind: 'add',
  name: 'client',
  target: 'east',
  dependencies: { server: 'relay@west' },
};
const removeRelay: InstanceChange = { kind: 'remove', name: 'relay', target: 'east' };

it('角色候选仅包含已绑定的正确实现，同机存在候选时也可显式选择跨机实例', () => {
  const config = workspace();
  const { revision, hosts, services, instances } = openInstanceEditor(config);
  expect(hosts.toSorted()).toEqual(['east', 'north', 'west']);
  expect(services).toContainEqual({ name: 'spare', use: 'frps', roles: [] });
  const client = services.find(({ name }) => name === 'client');
  expect(client).toEqual({
    name: 'client',
    use: 'frpc',
    roles: [{ role: 'server', use: 'frps', candidates: expect.any(Array) }],
  });
  expect(client?.roles[0]?.candidates.toSorted()).toEqual(['relay@east', 'relay@west']);
  expect(instances).toContainEqual({ name: 'relay', target: 'east', dependencies: {} });
  expect(previewInstanceChange(addClient, revision, config)).toEqual({
    kind: 'add',
    name: 'client',
    target: 'east',
    use: 'frpc',
    after: { server: 'relay@west' },
  });
  expect(readFileSync(config, 'utf8')).toBe(declaration);
  saveInstanceChange(addClient, revision, config);
  expect(parseConfig(readFileSync(config, 'utf8')).targets.east).toContainEqual({
    client: { server: 'relay@west' },
  });
});

it('无依赖实例存为裸服务名，解绑最后一个实例保留主机和服务定义', () => {
  const config = workspace();
  saveInstanceChange(addSpare, openInstanceEditor(config).revision, config);
  expect(parseConfig(readFileSync(config, 'utf8')).targets.north).toEqual(['spare']);
  const remove: InstanceChange = { kind: 'remove', name: 'spare', target: 'north' };
  saveInstanceChange(remove, openInstanceEditor(config).revision, config);
  expect(parseConfig(readFileSync(config, 'utf8'))).toEqual(parseConfig(declaration));
});

it('将依赖改为同机实例后，可解绑原提供方而不影响同名实例', () => {
  const config = workspace();
  const { revision } = openInstanceEditor(config);
  const edit: InstanceChange = { ...addClient, kind: 'edit', target: 'west' };
  expect(previewInstanceChange(edit, revision, config)).toEqual({
    kind: 'edit',
    name: 'client',
    target: 'west',
    use: 'frpc',
    before: { server: 'relay@east' },
    after: { server: 'relay@west' },
  });
  saveInstanceChange(edit, revision, config);
  const updated = openInstanceEditor(config);
  expect(updated.instances).toContainEqual({
    name: 'client',
    target: 'west',
    dependencies: { server: 'relay@west' },
  });
  saveInstanceChange(removeRelay, updated.revision, config);
  expect(parseConfig(readFileSync(config, 'utf8')).targets).toEqual({
    east: [],
    west: ['relay', { client: { server: 'relay@west' } }],
    north: [],
  });
});

it.each<[string, InstanceChange]>([
  ['未知主机', { ...addSpare, target: 'missing' }],
  ['未知服务', { ...addSpare, name: 'missing' }],
  ['重复绑定', { ...addClient, target: 'west' }],
  ['编辑未绑定实例', { ...addClient, kind: 'edit' }],
  ['解绑仍被引用的实例', removeRelay],
  ['省略依赖字段', { kind: 'add', name: 'spare', target: 'north' } as InstanceChange],
  ['自动推断同机依赖', { ...addClient, dependencies: {} }],
  ['未知角色', { ...addClient, dependencies: { server: 'relay@west', extra: 'relay@east' } }],
  ['不完整引用', { ...addClient, dependencies: { server: 'relay' } }],
  ['未绑定的提供方', { ...addClient, dependencies: { server: 'relay@north' } }],
  ['提供方实现不符', { ...addClient, dependencies: { server: 'client@west' } }],
  ['同机端口冲突', { ...addSpare, target: 'east' }],
  [
    '依赖无变化',
    { kind: 'edit', name: 'client', target: 'west', dependencies: { server: 'relay@east' } },
  ],
])('预览和保存均拒绝%s', (_, change) => {
  const config = workspace();
  const { revision } = openInstanceEditor(config);
  const invalid = expect.objectContaining({ kind: 'invalid' });
  expect(() => previewInstanceChange(change, revision, config)).toThrow(invalid);
  expect(() => saveInstanceChange(change, revision, config)).toThrow(invalid);
  expect(readFileSync(config, 'utf8')).toBe(declaration);
});

it('预览后声明发生变化时拒绝覆盖', () => {
  const config = workspace();
  const { revision } = openInstanceEditor(config);
  previewInstanceChange(addSpare, revision, config);
  const updated = declaration.replace('19000', '19001');
  writeFileSync(config, updated);
  expect(() => saveInstanceChange(addSpare, revision, config)).toThrow(
    expect.objectContaining({ kind: 'conflict' }),
  );
  expect(readFileSync(config, 'utf8')).toBe(updated);
});
