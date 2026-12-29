import { readFileSync, readdirSync } from 'node:fs';
import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { validateConfig } from '@infrahub/infra';
import { editorSchema, schemaUrl } from '../src/config/schema.ts';

const accepts = new Ajv().compile(editorSchema());

it.each([{ targets: {} }, { targets: { idle: [] } }])(
  '编辑器 Schema 和部署契约都允许空声明或空主机：$targets',
  ({ targets }) => {
    const document = { services: {}, targets };
    expect(accepts(document), JSON.stringify(accepts.errors)).toBe(true);
    expect(validateConfig(document)).toEqual({ valid: true, value: document });
  },
);

const examples = new URL('../.examples/', import.meta.url);
it.each(readdirSync(examples).filter((file) => file.endsWith('.yml')))(
  '示例 %s 同时符合编辑器 Schema 和部署契约',
  (file) => {
    const url = new URL(file, examples);
    const source = readFileSync(url, 'utf8');
    const modeline = /^# yaml-language-server: \$schema=(\S+)/.exec(source);
    expect(new URL(modeline?.[1] ?? '', url).href).toBe(schemaUrl.href);
    const document = parse(source);
    expect(accepts(document), JSON.stringify(accepts.errors)).toBe(true);
    expect(validateConfig(document)).toMatchObject({ valid: true });
  },
);

it('按 use 而非逻辑名选择字段，允许省略带默认值的配置和嵌套字段', () => {
  const document = parse(`services:
  control: {use: pasarguard-panel}
  gateway: {use: frps, config: {allow_ports: [18080]}}
  tunnel:
    use: frpc
    config:
      proxies: [{name: control, local_port: 8000, remote_port: 18080}]
targets:
  host: [control, gateway, {tunnel: {server: gateway@host}}]`);
  expect(accepts(document)).toBe(true);
  document.services.control.config = { app_port: 8000 };
  expect(accepts(document)).toBe(false);
  document.services.control = { use: 'beszel-hub' };
  expect(accepts(document)).toBe(false);
});
