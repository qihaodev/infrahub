import { expect, it } from 'vitest';
import { validateConfig } from '@infrahub/infra';
import { runCli } from './cli-runner.ts';

const caddyfile = '\n  {{ literal }}\r\nnot Caddy syntax  \n';
const web = { use: 'caddy', config: { caddyfile } };

it('Caddy 保留多行原文，不解析语法或跨主机占用端口', () => {
  const result = validateConfig({
    services: { web, panel: { use: '3x-ui' } },
    targets: { one: ['web'], two: ['panel'] },
  });
  expect(result).toMatchObject({ valid: true, value: { services: { web } } });
});

it.each([
  {},
  { caddyfile: 42 },
  { caddyfile: '' },
  { caddyfile: ' \n\t' },
  { caddyfile: null },
  { caddyfile: 'first\nsecond\0' },
  { caddyfile, port: 8080 },
])('拒绝非法 Caddy 配置 %j', (config) => {
  expect(
    validateConfig({ services: { web: { use: 'caddy', config } }, targets: { one: ['web'] } }),
  ).toMatchObject({ valid: false });
});

it('原生配置通过私有变量文件传递，不受单个命令行参数长度限制', async () => {
  const config = `services:
  web:
    use: caddy
    config:
      caddyfile: |
        # {{ literal }} ${'x'.repeat(300_000)}
        example.com {
          respond "ok"
        }
targets: {one: [web]}`;
  const result = await runCli(['deploy'], config);
  expect(result.exitCode).toBe(0);
  expect(result.calls.at(-1)?.playbook).toBe('services/caddy/deploy.yml');
  expect(result.leftoverInventories).toEqual([]);
});

it('不假定 Caddy 占用同机的 80 和 443', () => {
  const gateway = { use: 'caddy', config: { caddyfile: ':8080 {\n  respond "ok"\n}' } };
  const result = validateConfig({
    services: { gateway, panel: { use: '3x-ui', config: { panel_port: 80 } } },
    targets: { one: ['panel', 'gateway'] },
  });
  expect(result.valid).toBe(true);
});
