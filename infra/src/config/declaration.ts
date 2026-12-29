import { Ajv, type ErrorObject } from 'ajv';
import { Type, type Static, type TSchema } from 'typebox';
import { pointerPath, type ValidationIssue } from './issues.ts';

const identifierPattern = '[A-Za-z0-9][A-Za-z0-9._-]*';
export const IDENTIFIER = new RegExp(`^${identifierPattern}$`);
// Host names shadow Ansible inventory groups and the implicit controller.
const aliasPattern = `(?!(?:localhost|127\\.0\\.0\\.1|all|ungrouped|targets|providers)$)${identifierPattern}`;
const servicePattern = '[a-z0-9][a-z0-9_-]*';
export const SSH_ALIAS = new RegExp(`^${aliasPattern}$`);
export const serviceName = Type.String({ pattern: `^${servicePattern}$` });
export const reference = Type.String({ pattern: `^${servicePattern}@${aliasPattern}$` });

export function serviceSchema<U extends TSchema, C extends TSchema>(use: U, config: C) {
  return Type.Object({ use, config }, { additionalProperties: false });
}

export function declarationSchema<S extends TSchema, R extends TSchema>(
  service: S,
  dependencies: R,
  host: string,
) {
  const binding = Type.Record(serviceName, dependencies, {
    description: '按角色绑定依赖。每项只声明一个逻辑服务，即使同机也要填写完整的服务名@主机别名。',
    minProperties: 1,
    maxProperties: 1,
    additionalProperties: false,
  });
  return Type.Object(
    {
      services: Type.Record(serviceName, service, {
        description:
          '按逻辑服务名定义实现和配置。名称用小写字母、数字、短横线或下划线，以字母或数字开头。',
        additionalProperties: false,
      }),
      targets: Type.Record(
        Type.String({ pattern: host }),
        Type.Array(Type.Union([serviceName, binding]), { uniqueItems: true }),
        {
          description:
            '按 SSH 主机别名列出要部署的实例。空数组表示仅声明主机。保留名：localhost、127.0.0.1、all、ungrouped、targets、providers。无依赖时直接写逻辑服务名，有依赖时按角色绑定。',
          additionalProperties: false,
        },
      ),
    },
    { additionalProperties: false },
  );
}

const definition = serviceSchema(
  serviceName,
  Type.Optional(Type.Record(Type.String(), Type.Unknown())),
);
const roles = Type.Record(serviceName, reference, {
  minProperties: 1,
  additionalProperties: false,
});
// Runtime checks aliases and service contracts separately to report precise field paths.
const declaration = declarationSchema(definition, roles, '^[\\s\\S]*$');

export type Declaration = Static<typeof declaration>;
export type Service = Required<Static<typeof definition>>;
export type Instance = { name: string; target: string; dependencies: Static<typeof roles> };
const ajv = new Ajv({ allErrors: true, ownProperties: true });
export const validateDeclaration = ajv.compile<Declaration>(declaration);

export function declarationProblems(errors: ErrorObject[], document: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const { instancePath, keyword, params, message } of errors) {
    const path = pointerPath(instancePath);
    const report = (text: string, fieldPath = path) =>
      issues.push({ path: fieldPath, message: text });
    const [section, key] = path;
    const field = path.join('.');
    if (
      (!instancePath && keyword !== 'additionalProperties') ||
      (path.length === 1 && keyword === 'type')
    ) {
      return [
        {
          path,
          message:
            'expected top-level services and targets mappings; see infra/.examples/infra.yml',
        },
      ];
    }
    if (keyword === 'additionalProperties') {
      const extra = params.additionalProperty;
      report(
        field === 'services'
          ? `Invalid service name ${extra}`
          : `${field || 'declaration'}: unknown field ${extra}`,
        [...path, extra],
      );
    } else if (keyword === 'required')
      report(`${field}.${params.missingProperty} is required`, [...path, params.missingProperty]);
    else if (section === 'targets' && key !== undefined && path.length === 2) {
      if (!SSH_ALIAS.test(key)) report(`Invalid SSH alias ${JSON.stringify(key)}`);
      if (keyword === 'uniqueItems') {
        const duplicate = (document as Declaration).targets[key]?.[params.i];
        const service = typeof duplicate === 'string' ? duplicate : Object.keys(duplicate ?? {})[0];
        report(`${field} declares ${service} more than once`);
      } else report(`${field} must be a service list`);
    } else if (section === 'targets' && path.length >= 3) {
      if (path.length === 5) report(`${field} must reference a service@target instance`);
      else if (path.length === 4) report(`${field} must map dependency roles to instances`);
      else if (keyword !== 'type' && keyword !== 'anyOf')
        report(`${field} must declare exactly one service`);
      else if (
        keyword === 'anyOf' &&
        !issues.some((issue) => issue.path.slice(0, 3).join('.') === field)
      )
        report(`${field} must be a service name or a single service binding`);
    } else report(`${field} ${message}`);
  }
  return issues;
}
