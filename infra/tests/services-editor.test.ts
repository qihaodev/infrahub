import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openServiceEditor,
  parseConfig,
  previewServiceChange,
  saveServiceChange,
  type ServiceChange,
} from '@infrahub/infra';
import { expect, it, onTestFinished } from 'vitest';

const declaration = `services:
  relay: {use: frps, config: {allow_ports: [18000], bind_port: 7100}}
  other: {use: frps, config: {allow_ports: [19000]}}
targets:
  east: [relay]
  west: [relay]
  north: [other]
`;

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'infrahub-services-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'infra.yml');
  writeFileSync(config, declaration);
  return config;
}

const add: ServiceChange = {
  kind: 'add',
  name: 'spare',
  use: 'frps',
  config: { allow_ports: [17000, '18000-18999'] },
};

it('新增服务只写入原始配置，不补默认值，未绑定时可移除', () => {
  const config = workspace();
  const { revision } = openServiceEditor(undefined, config);
  expect(previewServiceChange(add, revision, config)).toEqual({
    kind: 'add',
    name: 'spare',
    use: 'frps',
    fields: ['allow_ports'],
    targets: [],
  });
  expect(readFileSync(config, 'utf8')).toBe(declaration);
  saveServiceChange(add, revision, config);
  const opened = openServiceEditor('spare', config);
  expect(opened.service).toEqual({
    name: 'spare',
    use: 'frps',
    config: { allow_ports: [17000, '18000-18999'] },
  });
  saveServiceChange({ kind: 'remove', name: 'spare' }, opened.revision, config);
  expect(parseConfig(readFileSync(config, 'utf8'))).toEqual(parseConfig(declaration));
});

it('编辑仅影响绑定该逻辑服务的主机，完整替换配置并保留其他定义和绑定', () => {
  const config = workspace();
  const { revision } = openServiceEditor('relay', config);
  const edit: ServiceChange = {
    kind: 'edit',
    name: 'relay',
    use: 'frps',
    config: { allow_ports: [18001] },
  };
  expect(previewServiceChange(edit, revision, config).targets.toSorted()).toEqual(['east', 'west']);
  saveServiceChange(edit, revision, config);
  const expected = parseConfig(declaration);
  expected.services.relay = { use: 'frps', config: { allow_ports: [18001] } };
  expect(parseConfig(readFileSync(config, 'utf8'))).toEqual(expected);
});

it.each<[string, ServiceChange]>([
  ['端口越界', { ...add, config: { allow_ports: [65536] } }],
  ['端口区间倒置', { ...add, config: { allow_ports: ['18000-17000'] } }],
  ['移除已绑定服务', { kind: 'remove', name: 'relay' }],
  ['替换服务实现', { kind: 'edit', name: 'relay', use: '3x-ui', config: {} }],
])('预览和保存均拒绝%s', (_, change) => {
  const config = workspace();
  const { revision } = openServiceEditor(undefined, config);
  const invalid = expect.objectContaining({ kind: 'invalid' });
  expect(() => previewServiceChange(change, revision, config)).toThrow(invalid);
  expect(() => saveServiceChange(change, revision, config)).toThrow(invalid);
  expect(readFileSync(config, 'utf8')).toBe(declaration);
});

it('预览后配置发生变化时拒绝覆盖', () => {
  const config = workspace();
  const { revision } = openServiceEditor(undefined, config);
  previewServiceChange(add, revision, config);
  const updated = declaration.replace('7100', '7200');
  writeFileSync(config, updated);
  expect(() => saveServiceChange(add, revision, config)).toThrow(
    expect.objectContaining({ kind: 'conflict' }),
  );
  expect(readFileSync(config, 'utf8')).toBe(updated);
});
