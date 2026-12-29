import { expect, it } from 'vitest';
import { bindings, parseConfig as parseDeclaration } from '../src/config/validation.ts';
import { defineService, resolveServices } from '../src/services/contract.ts';
import { contracts, getServices } from '../src/services/registry.ts';

function parseConfig(text: string, source: string) {
  return bindings(parseDeclaration(text, source));
}

const implementations = new Map([
  ['hub', defineService({ description: '测试 Hub', config: {} })],
  ['agent', defineService({ description: '测试 Agent', config: {}, dependencies: { hub: 'hub' } })],
]);

it.each([
  ['', 'hub', ['targets.two.0.client.hub is required']],
  [
    '{other: control@one}',
    'hub',
    ['targets.two.0.client.other: unknown role for agent', 'targets.two.0.client.hub is required'],
  ],
  ['{hub: control@one}', 'hub', []],
  [
    '{hub: control@one}',
    'unknown',
    [
      'services.control.use: unknown implementation unknown',
      'targets.two.0.client.hub: control@one must use hub',
    ],
  ],
])('按角色验证提供方 %s → %s', (dependencies, provider, expected) => {
  const { services, targets } = parseConfig(
    `services:
  control: {use: ${provider}}
  client: {use: agent}
targets: {one: [control], two: [${dependencies ? `{client: ${dependencies}}` : 'client'}]}`,
    'infra.yml',
  );
  expect(
    resolveServices(services, implementations, targets).issues.map((issue) => issue.message),
  ).toEqual(expected);
});

it('服务列表仅为有管理入口的服务返回端口配置键和路径', () => {
  const entries = getServices().filter((service) => service.management);
  expect(Object.fromEntries(entries.map(({ use, management }) => [use, management]))).toEqual({
    '3x-ui': { port: 'panel_port', path: '/' },
    'pasarguard-panel': { port: 'panel_port', path: '/' },
    'beszel-hub': { port: 'app_port', path: '/' },
    cliproxyapi: { port: 'app_port', path: '/management.html' },
  });
});

it('Panel 默认使用 owner，支持自定义用户名并保留自动化账号名', () => {
  const { services } = parseConfig(
    `services:
  first: {use: pasarguard-panel}
  second: {use: pasarguard-panel, config: {owner_username: qihao}}
  invalid: {use: pasarguard-panel, config: {owner_username: InfraHub}}
targets: {one: [first], two: [second], three: [invalid]}`,
    'infra.yml',
  );
  const resolved = resolveServices(services, contracts);
  expect(resolved.services.get('first')?.config.owner_username).toBe('owner');
  expect(resolved.services.get('second')?.config.owner_username).toBe('qihao');
  expect(resolved.issues.map((issue) => issue.message)).toEqual([
    expect.stringContaining('reserved for automation'),
  ]);
});

it('默认值只进入解析结果，不修改原始配置', () => {
  const { services } = parseConfig(
    'services: {3x-ui: {use: 3x-ui}}\ntargets: {one: [3x-ui]}',
    'infra.yml',
  );
  const resolved = resolveServices(services, contracts);
  expect(resolved.issues).toEqual([]);
  expect(resolved.services.get('3x-ui')?.config).toEqual({ panel_port: 2053, proxy_port: 443 });
  expect(services.get('3x-ui')?.config).toEqual({});
});
