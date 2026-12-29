import { mkdir, writeFile } from 'node:fs/promises';
import { Type, type TObject, type TSchema } from 'typebox';
import { declarationSchema, reference, serviceSchema, SSH_ALIAS } from './declaration.ts';
import { contracts } from '../services/registry.ts';

// Ajv fills defaults before checking required properties. Editors validate the original YAML.
function inputSchema(schema: TSchema): TSchema {
  if (Type.IsArray(schema)) return { ...schema, items: inputSchema(schema.items) };
  if (Type.IsUnion(schema)) return { ...schema, anyOf: schema.anyOf.map(inputSchema) };
  return Type.IsObject(schema) ? inputObject(schema) : schema;
}

function inputObject(schema: TObject) {
  const required = schema.required?.filter(
    (key) => !Object.hasOwn(schema.properties[key], 'default'),
  );
  const properties = Object.entries(schema.properties).map(([key, field]) => {
    if (!('description' in field) || !field.description)
      throw new Error(`Missing description for ${key}`);
    const presence = required?.includes(key) ? '必填' : '可选';
    const fallback = 'default' in field ? `，默认 ${field.default}` : '';
    const description = `${presence}${fallback}。${field.description}`;
    return [key, { ...inputSchema(field), description }];
  });
  return { ...schema, properties: Object.fromEntries(properties), required };
}

export function editorSchema() {
  const services = Array.from(contracts, ([use, contract]) => {
    const config = inputObject(contract.config);
    const implementation = Type.Literal(use, { description: contract.description });
    const description = config.required?.length
      ? `${use} 的配置，必填。`
      : `${use} 的配置，可省略。`;
    const options = { ...config, description };
    return serviceSchema(
      implementation,
      config.required?.length ? options : Type.Optional(options),
    );
  });
  // A static schema can suggest role sets, but only the resolver knows the logical service's use.
  const roles = [];
  for (const [use, { dependencies }] of contracts) {
    const fields = Object.entries(dependencies).map(([role, provider]) => [
      role,
      {
        ...reference,
        description: `为 ${use} 绑定使用 ${provider} 的实例，格式为逻辑服务名@SSH 主机别名。`,
      },
    ]);
    if (fields.length)
      roles.push(Type.Object(Object.fromEntries(fields), { additionalProperties: false }));
  }
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'InfraHub 部署声明',
    ...declarationSchema({ oneOf: services }, Type.Union(roles), SSH_ALIAS.source),
  };
}

export const schemaUrl = new URL('../../../.cache/schemas/infra.schema.json', import.meta.url);

if (import.meta.main) {
  await mkdir(new URL('.', schemaUrl), { recursive: true });
  await writeFile(schemaUrl, JSON.stringify(editorSchema(), null, 2) + '\n');
}
