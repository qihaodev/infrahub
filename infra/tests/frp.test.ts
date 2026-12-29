import { expect, it } from 'vitest';
import { getServices, validateConfig } from '@infrahub/infra';
import { runCli } from './cli-runner.ts';

const proxy = { name: 'web-1', local_port: 80, remote_port: 18000 };
const server = {
  use: 'frps',
  config: { server_addr: 'relay.example.org', allow_ports: [17000, '18000-18999'] },
};
const client = { use: 'frpc', config: { proxies: [proxy] } };
const binding = { client: { server: 'relay@one' } };
const targets = { two: [binding], one: ['relay'] };

it('API 暴露依赖和监听端口，解析单端口及闭区间并仅在副本中填充默认值', () => {
  expect(getServices()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ use: 'frps', ports: ['bind_port'] }),
      expect.objectContaining({
        use: 'frpc',
        dependencies: { server: 'frps' },
        ports: ['admin_port'],
      }),
    ]),
  );
  const proxies = [
    proxy,
    { ...proxy, name: 'api', remote_port: 17000 },
    { ...proxy, name: 'end', remote_port: 18999 },
  ];
  const result = validateConfig({
    services: { client: { ...client, config: { proxies } }, relay: server },
    targets,
  });
  expect(result).toMatchObject({
    valid: true,
    value: {
      services: {
        relay: { config: { bind_port: 7000 } },
        client: {
          config: { admin_port: 7400, proxies: proxies.map(() => ({ local_ip: '127.0.0.1' })) },
        },
      },
    },
  });
  expect(proxy).not.toHaveProperty('local_ip');
});

it('省略 server_addr 时由 frpc 在目标环境解析地址，不从 SSH 别名推断', () => {
  const relay = { use: 'frps', config: { allow_ports: [18000] } };
  const result = validateConfig({ services: { relay, client }, targets });
  if (!result.valid) throw new Error(JSON.stringify(result.issues));
  expect(result.value.services.relay?.config).toEqual({ allow_ports: [18000], bind_port: 7000 });
});

it.each([
  { server_addr: '' },
  { server_addr: '999.1.1.1' },
  { server_addr: 'a.-bad' },
  { server_addr: 'https://relay.example.org' },
  { bind_port: 1023 },
  { allow_ports: [] },
  { allow_ports: [443] },
  { allow_ports: ['18000'] },
  { allow_ports: ['18000-17999'] },
  { allow_ports: ['1023-18000'] },
  { allow_ports: ['18000-65536'] },
])('拒绝非法 frps 参数 %j', (patch) => {
  const relay = { ...server, config: { ...server.config, ...patch } };
  expect(validateConfig({ services: { relay }, targets: { one: ['relay'] } })).toMatchObject({
    valid: false,
    issues: expect.arrayContaining([
      expect.objectContaining({ path: expect.arrayContaining([Object.keys(patch)[0]]) }),
    ]),
  });
});

it('frpc 实例必须指定 server', () => {
  expect(
    validateConfig({
      services: { relay: server, client },
      targets: { ...targets, two: ['client'] },
    }),
  ).toMatchObject({
    valid: false,
    issues: [{ path: ['targets', 'two', '0', 'client', 'server'] }],
  });
});

it.each([
  [{ config: {} }, 'config.proxies'],
  [{ config: { proxies: [] } }, 'config.proxies'],
  [{ config: { admin_port: 0, proxies: [proxy] } }, 'config.admin_port'],
  [{ config: { proxies: [{ ...proxy, local_port: 7400 }] } }, 'config.proxies.0.local_port'],
  [{ config: { proxies: [{ ...proxy, name: 'bad/name' }] } }, 'config.proxies.0.name'],
  [{ config: { proxies: [proxy, { ...proxy, remote_port: 18001 }] } }, 'config.proxies.1.name'],
  [{ config: { proxies: [{ ...proxy, local_ip: 'invalid' }] } }, 'config.proxies.0.local_ip'],
  [{ config: { proxies: [{ name: 'test', remote_port: 18000 }] } }, 'config.proxies.0.local_port'],
  [{ config: { proxies: [{ name: 'test', local_port: 80 }] } }, 'config.proxies.0.remote_port'],
  [{ config: { proxies: [{ ...proxy, remote_port: 1023 }] } }, 'config.proxies.0.remote_port'],
])('定位非法 frpc 参数 %j', (patch, field) => {
  expect(
    validateConfig({ services: { relay: server, client: { ...client, ...patch } }, targets }),
  ).toMatchObject({
    valid: false,
    issues: [{ path: ['services', 'client', ...field.split('.')] }],
  });
});

it('同机 frpc 需要不同的管理端口', () => {
  const proxies = [{ ...proxy, remote_port: 18001 }];
  const services = { relay: server, client, other: { ...client, config: { proxies } } };
  const bindings = { ...targets, two: [binding, { other: binding.client }] };
  expect(validateConfig({ services, targets: bindings })).toMatchObject({
    valid: false,
    issues: [{ message: expect.stringContaining('two: port 7400 conflicts') }],
  });
  const other = { ...client, config: { proxies, admin_port: 7401 } };
  expect(validateConfig({ services: { ...services, other }, targets: bindings }).valid).toBe(true);
});

it.each(['127.0.0.1', '0.0.0.0', '::ffff:0.0.0.0', '::ffff:127.0.0.1', '0:0:0:0:0:FFFF:7F00:1'])(
  '禁止通过 %s 转发自身的管理端口',
  (local_ip) => {
    const proxies = [{ ...proxy, local_ip, local_port: 7401 }];
    const services = {
      relay: server,
      client: { ...client, config: { admin_port: 7401, proxies } },
    };
    expect(validateConfig({ services, targets })).toMatchObject({
      valid: false,
      issues: [{ path: ['services', 'client', 'config', 'proxies', '0', 'local_port'] }],
    });
  },
);

it('禁止转发同机另一实例的 frpc 管理 API，但不占用其他机器的端口', () => {
  const services = {
    relay: server,
    client: { use: 'frpc', config: { proxies: [{ ...proxy, local_port: 7401 }] } },
    other: {
      use: 'frpc',
      config: { admin_port: 7401, proxies: [{ ...proxy, remote_port: 18001 }] },
    },
  };
  const other = { other: binding.client };
  expect(
    validateConfig({ services, targets: { ...targets, two: [binding, other] } }),
  ).toMatchObject({
    valid: false,
    issues: [{ path: ['services', 'client', 'config', 'proxies', '0', 'local_port'] }],
  });
  expect(validateConfig({ services, targets: { ...targets, three: [other] } }).valid).toBe(true);
});

it.each(['::1', '127.0.0.2'])('允许转发绑定在不同地址 %s 的同端口服务', (local_ip) => {
  const proxies = [{ ...proxy, local_ip, local_port: 7400 }];
  const services = { relay: server, client: { ...client, config: { proxies } } };
  expect(validateConfig({ services, targets }).valid).toBe(true);
});

it('映射端口的占用及白名单由 frps 在注册时判断', () => {
  const proxies = [
    proxy,
    { ...proxy, name: 'other' },
    { name: 'api', local_port: 7000, remote_port: 7000 },
  ];
  const services = { relay: server, client: { ...client, config: { proxies } } };
  expect(validateConfig({ services, targets: { one: ['relay', binding] } }).valid).toBe(true);
});

it('CLI 在连接前拒绝同机显式监听端口冲突', async () => {
  const run = await runCli(
    ['check', '-s', 'client'],
    `services:
  client: {use: frpc, config: {proxies: [{name: web, local_port: 80, remote_port: 18000}]}}
  relay: {use: frps, config: {server_addr: '2001:db8::1', bind_port: 8000, allow_ports: [18000]}}
  panel: {use: pasarguard-panel}
targets: {two: [{client: {server: relay@one}}], one: [relay, panel]}`,
  );
  expect(run.exitCode).toBe(2);
  expect(run.stderr).toContain('one: port 8000 conflicts');
  expect(run.calls).toEqual([]);
});
