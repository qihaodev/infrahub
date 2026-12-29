import { expect, it } from 'vitest';
import { selectTargets } from '../src/config/config.ts';
import { bindings, parseConfig as parseDeclaration } from '../src/config/validation.ts';
import { ConfigError } from '../src/config/issues.ts';

function parseConfig(text: string, source: string) {
  const deployment = bindings(parseDeclaration(text, source));
  if (deployment.issues.length) throw new ConfigError(deployment.issues, source);
  return deployment;
}

const deployment = parseConfig(
  `services:
  main: {use: api}
  lab: {use: api}
  unused: {use: web}
targets:
  vps1: [main, lab]
  vps2: [main]
`,
  'infra.yml',
);

it('按服务名、SSH 别名及交集选择实例，同一实现的服务互不影响', () => {
  expect(selectTargets(deployment, { service: 'main' }).targets).toEqual(['vps1', 'vps2']);
  expect(selectTargets(deployment, { target: 'vps1' }).instances).toMatchObject([
    { name: 'main', target: 'vps1' },
    { name: 'lab', target: 'vps1' },
  ]);
  expect(selectTargets(deployment, { service: 'main', target: 'vps1' }).instances).toMatchObject([
    { name: 'main', target: 'vps1' },
  ]);
  expect(() => selectTargets(deployment, { service: 'api' })).toThrow('Undeclared service api');
  expect(() => selectTargets(deployment, { service: 'unused' })).toThrow('no assigned targets');
  expect(() => selectTargets(deployment, { service: 'lab', target: 'vps2' })).toThrow(
    'lab does not declare host vps2',
  );
});

it.each([
  ['services: {app: {targets: [vps1]}}', 'infra/.examples/infra.yml'],
  ['services: []\ntargets: {}', 'services and targets'],
  ['services: {}\ntargets: []', 'services and targets'],
  ['services: {}\ntargets: {"bad alias": []}', 'Invalid SSH alias'],
  ['services: {app: {}}\ntargets: {vps1: [app]}', 'app.use'],
  ['services: {app: {use: ../api}}\ntargets: {vps1: [app]}', 'app.use'],
  ['services: {app: {use: api, confg: {}}}\ntargets: {vps1: [app]}', 'unknown field confg'],
  ['services: {app: {use: api}}\ntargets: {vps1: app}', 'must be a service list'],
  [
    'services: {app: {use: api, dependencies: {}}}\ntargets: {one: [app]}',
    'unknown field dependencies',
  ],
  [
    'services: {app: {use: api}}\ntargets: {one: [app, {app: {db: app@one}}]}',
    'declares app more than once',
  ],
  ['services: {}\ntargets: {one: [{a: {db: app@one}, b: {db: app@one}}]}', 'exactly one service'],
  ['services: {}\ntargets: {one: [{app: {}}]}', 'must map dependency roles'],
  ['services: {app: {use: api}}\ntargets: {vps1: [api]}', 'undeclared service'],
])('Reject invalid declaration: %s', (text, error) => {
  expect(() => parseConfig(text, 'infra.yml')).toThrow(error);
});

it('保留未加引号的 SSH 别名，避免 YAML 将它们解析成另一台主机', () => {
  const result = parseConfig(
    'services: {app: {use: api}}\ntargets: {001: [app], 1: [app]}',
    'infra.yml',
  );
  expect(selectTargets(result, { target: '001' }).targets).toEqual(['001']);
  expect(selectTargets(result, { target: '1' }).targets).toEqual(['1']);
});

it('保留字符串锚点作为绑定键，并在键解析后检查重名', () => {
  const yaml = `services: {&client tunnel: {use: api}, gateway: {use: web}}
targets: {001: [gateway, {*client : {server: gateway@001}}]}`;
  expect(parseConfig(yaml, 'infra.yml').targets.get('001')?.[1]?.name).toBe('tunnel');
  expect(() => parseDeclaration(yaml.replace('001: [', '"001": [gateway], 001: ['))).toThrow(
    'Map keys must be unique',
  );
});

it.each(['localhost', '127.0.0.1', 'all', 'ungrouped', 'targets', 'providers'])(
  '拒绝会占用 Ansible 控制端或组名的别名 %s',
  (host) => {
    expect(() =>
      parseConfig(`services: {app: {use: api}}\ntargets: {${host}: [app]}`, 'infra.yml'),
    ).toThrow('Invalid SSH alias');
  },
);

it('多机共享显式依赖，筛选消费者不选中提供方', () => {
  const config = parseConfig(
    `services:
  hub: {use: monitor}
  agent: {use: client}
targets:
  host.one: [{agent: {hub: hub@host.one}}, hub]
  host-two: [{agent: {hub: hub@host.one}}]`,
    'infra.yml',
  );
  expect(selectTargets(config, { service: 'agent' }).instances).toEqual([
    { name: 'agent', target: 'host.one', dependencies: { hub: 'hub@host.one' } },
    { name: 'agent', target: 'host-two', dependencies: { hub: 'hub@host.one' } },
  ]);
});

it.each([
  ['hub', 'must reference a service@target'],
  ['hub@one@two', 'must reference a service@target'],
  ['hub@two', 'unbound instance hub@two'],
  ['app@two', 'Dependency cycle: app@two -> app@two'],
  ['hub@one', 'Dependency cycle: hub@one -> app@two -> hub@one'],
])('拒绝非法依赖 %s', (reference, error) => {
  expect(() =>
    parseConfig(
      `services:
  hub: {use: server}
  app: {use: client}
targets:
  one: [{hub: {other: app@two}}]
  two: [{app: {hub: ${reference}}}]`,
      'infra.yml',
    ),
  ).toThrow(error);
});

it('重复的 YAML 键报错时不输出配置内容', () => {
  expect(() => parseConfig('services: {}\nservices: secret-value', 'infra.yml')).toThrow(
    /^infra.yml: Invalid YAML: Map keys must be unique$/,
  );
});

it('一次报告服务定义和部署绑定中的多处错误', () => {
  expect(() =>
    parseConfig(
      `services:
  app: {use: api, config: []}
targets:
  vps1: [app, app]
  "bad alias": app
`,
      'infra.yml',
    ),
  ).toThrow(
    /app.config.*\n.*declares app more than once.*\n.*Invalid SSH alias.*\n.*must be a service list/,
  );
});
