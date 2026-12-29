import { expect, it } from 'vitest';
import { stringify } from 'yaml';
import { getServices, validateConfig } from '@infrahub/infra';
import { runCli } from './cli-runner.ts';

const owner_email = 'owner@example.org';
const hub_url = 'https://metrics.example.org';
const monitor = { use: 'beszel-hub', config: { owner_email } };
const services = { monitor, sensor: { use: 'beszel-agent' } };
const targets = { two: [{ sensor: { hub: 'monitor@one' } }], one: ['monitor'] };

function validateHub(config: Record<string, unknown>) {
  return validateConfig({ services: { ...services, monitor: { ...monitor, config } }, targets });
}

it('未配置入口时默认启用应用和 Agent TLS 网关两个监听端口', () => {
  expect(getServices()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ use: 'beszel-hub', ports: ['app_port', 'agent_port'] }),
      expect.objectContaining({ use: 'beszel-agent', dependencies: { hub: 'beszel-hub' } }),
    ]),
  );
  expect(validateHub({ owner_email })).toMatchObject({
    valid: true,
    value: { services: { monitor: { config: { owner_email, app_port: 8090, agent_port: 8091 } } } },
  });
});

it.each(['https://app.example.org', 'http://localhost:8090', 'http://127.0.0.1', 'http://[::1]'])(
  '浏览器入口 %s 不替代 Agent TLS 网关',
  (app_url) => {
    const config = { owner_email, app_url, agent_port: 9000 };
    expect(validateHub(config)).toMatchObject({
      valid: true,
      value: { services: { monitor: { config: { ...config, app_port: 8090 } } } },
    });
  },
);

it('显式 Agent HTTPS 入口独立于浏览器入口且释放默认网关端口', () => {
  const config = {
    owner_email,
    app_url: 'https://app.example.org',
    hub_url: `${hub_url}:8443`,
    app_port: 8091,
  };
  const result = validateHub(config);
  expect(result.valid).toBe(true);
  if (result.valid) expect(result.value.services.monitor?.config).toStrictEqual(config);
});

it('允许带标签的邮箱和大小写混合的域名', () => {
  expect(validateHub({ owner_email: 'First.Last+hub@My-Host.Example.org' }).valid).toBe(true);
});

it.each([
  '.owner@example.org',
  'owner.@example.org',
  'a..b@example.org',
  'owner@-example.org',
  'owner@example-.org',
  'owner@example.123',
  'owner@example.x',
  `owner@${'x'.repeat(64)}.org`,
  `${'x'.repeat(65)}@example.org`,
  `owner@${'example.'.repeat(31)}org`,
])('拒绝非法管理员邮箱 #%#', (email) => {
  expect(validateHub({ owner_email: email })).toMatchObject({
    valid: false,
    issues: [{ path: ['services', 'monitor', 'config', 'owner_email'] }],
  });
});

it.each([
  [{ owner_email, hub_port: 8090 }, 'hub_port'],
  [{ owner_email, app_port: 8091 }, 'agent_port'],
  [{ owner_email, app_port: 9000, agent_port: 9000 }, 'agent_port'],
  [{ owner_email, hub_url, agent_port: 8091 }, 'agent_port'],
  [{ owner_email, hub_url: 'http://localhost:8090' }, 'hub_url'],
  [{ owner_email, app_port: 65536 }, 'app_port'],
  [{ owner_email, agent_port: 0 }, 'agent_port'],
  [{ hub_url }, 'owner_email'],
  [{ hub_url, owner_email: 'invalid' }, 'owner_email'],
  [{ hub_url, owner_email: 'InfraHub@mock.test' }, 'owner_email'],
] as const)('定位非法 Hub 配置 %j', (config, field) => {
  expect(validateHub(config)).toMatchObject({
    valid: false,
    issues: [{ path: ['services', 'monitor', 'config', field] }],
  });
});

it.each([
  'http://metrics.example.org',
  'https://hub.infrahub.internal:8091',
  `${hub_url}/`,
  `${hub_url}/api`,
  `${hub_url}?query`,
  `${hub_url}#fragment`,
  `${hub_url}:0`,
  `${hub_url}:65536`,
  `${hub_url}\n`,
  'https://${HOST}',
  'https://{{host}}',
  'https://user@metrics.example.org',
])('拒绝非规范 HTTPS origin 且不回显输入 #%#', (value) => {
  for (const field of ['app_url', 'hub_url']) {
    const result = validateHub({ owner_email, [field]: value });
    expect(result).toMatchObject({
      valid: false,
      issues: [{ path: ['services', 'monitor', 'config', field] }],
    });
    if (!result.valid) expect(result.issues[0]?.message).not.toContain(value);
  }
});

it('Agent 必须绑定 Hub 且不接受自定义配置', () => {
  const sensor = { ...services.sensor, config: { hub_url } };
  expect(
    validateConfig({ services: { ...services, sensor }, targets: { ...targets, two: ['sensor'] } }),
  ).toMatchObject({
    valid: false,
    issues: [
      { path: ['services', 'sensor', 'config', 'hub_url'] },
      { path: ['targets', 'two', '0', 'sensor', 'hub'] },
    ],
  });
});

it('完整部署先执行 Hub，再执行绑定的 Agent', async () => {
  const run = await runCli(['deploy'], stringify({ services, targets }));
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls.slice(2)).toMatchObject([
    { playbook: 'services/beszel-hub/deploy.yml', hosts: ['one'] },
    { playbook: 'services/beszel-agent/deploy.yml', hosts: ['two'], providers: ['one'] },
  ]);
});

it('只部署 Agent 时先检查外部 Hub，Hub 仅作为委派主机', async () => {
  const run = await runCli(['deploy', '-s', 'sensor'], stringify({ services, targets }));
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls).toMatchObject([
    { playbook: 'host/check.yml', hosts: ['two'] },
    { playbook: 'services/beszel-hub/ready.yml', hosts: ['one'] },
    { playbook: 'host/docker.yml', hosts: ['two'] },
    { playbook: 'services/beszel-agent/deploy.yml', hosts: ['two'], providers: ['one'] },
  ]);
});
