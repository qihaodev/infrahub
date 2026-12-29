import { expect, it } from 'vitest';
import { validateConfig } from '@infrahub/infra';

const proxy = { use: 'cliproxyapi' };

it('CLIProxyAPI 默认占用同机端口 8317', () => {
  expect(validateConfig({ services: { proxy }, targets: { one: ['proxy'] } })).toMatchObject({
    valid: true,
    value: { services: { proxy: { config: { app_port: 8317 } } } },
  });
  expect(
    validateConfig({
      services: { proxy, second: { ...proxy, config: { app_port: 8317 } } },
      targets: { one: ['proxy', 'second'] },
    }),
  ).toMatchObject({
    valid: false,
    issues: [{ path: ['services', 'second', 'config', 'app_port'] }],
  });
});
