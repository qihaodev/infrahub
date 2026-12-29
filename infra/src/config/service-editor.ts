import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import { Type, type Static } from 'typebox';
import { DEFAULT_CONFIG } from '../paths.ts';
import { contracts } from '../services/registry.ts';
import { serviceName, type Declaration, type Service } from './declaration.ts';
import { editService } from './declaration-yaml.ts';
import { inputIssue } from './plain-data.ts';
import { listInstances, validateConfig } from './validation.ts';
import {
  checkRevision,
  declaration,
  readWorkspaceFiles,
  WorkspaceEditError,
  writeWorkspaceFiles,
} from './workspace-files.ts';

const request = Type.Union([
  Type.Object(
    {
      kind: Type.Union([Type.Literal('add'), Type.Literal('edit')]),
      name: serviceName,
      use: serviceName,
      config: Type.Record(Type.String(), Type.Unknown()),
    },
    { additionalProperties: false },
  ),
  Type.Object({ kind: Type.Literal('remove'), name: serviceName }, { additionalProperties: false }),
]);
export type ServiceChange = Static<typeof request>;
export type ServicePreview = {
  kind: ServiceChange['kind'];
  name: string;
  use: string;
  fields: string[];
  targets: string[];
};
const validRequest = new Ajv({ ownProperties: true }).compile<ServiceChange>(request);

function existing(data: Declaration, name: string): Service {
  if (!Object.hasOwn(data.services, name))
    throw new WorkspaceEditError('未找到该逻辑服务，请刷新声明。');
  const { use, config = {} } = data.services[name]!;
  return { use, config };
}

/** Only an explicit selection reads raw settings; these may contain sensitive text. */
export function openServiceEditor(name?: string, config = DEFAULT_CONFIG) {
  const { revision, yaml } = readWorkspaceFiles(config);
  const data = declaration(yaml.text);
  const service = name === undefined ? undefined : { name, ...existing(data, name) };
  return { revision, service };
}

function prepare(change: ServiceChange, revision: string, config: string) {
  if (inputIssue(change) || !validRequest(change))
    throw new WorkspaceEditError(
      '请检查服务类型、配置和逻辑名称（小写字母或数字开头，仅可含小写字母、数字、下划线和短横线）。',
    );
  const files = readWorkspaceFiles(config);
  checkRevision(files.revision, revision);
  const data = declaration(files.yaml.text);
  const { name, kind } = change;
  if (kind === 'add' && Object.hasOwn(data.services, name))
    throw new WorkspaceEditError('逻辑名称已被使用。');
  const before = kind === 'add' ? undefined : existing(data, name);
  const after = change.kind === 'remove' ? undefined : { use: change.use, config: change.config };
  if (before && after && before.use !== after.use)
    throw new WorkspaceEditError('编辑配置不能更换服务实现。');
  const targets = listInstances(data)
    .filter((instance) => instance.name === name)
    .map((instance) => instance.target);
  if (!after && targets.length) throw new WorkspaceEditError('请先解除该服务的所有实例绑定。');
  const keys = new Set([...Object.keys(before?.config ?? {}), ...Object.keys(after?.config ?? {})]);
  const fields = [...keys].filter(
    (key) => !isDeepStrictEqual(before?.config[key], after?.config[key]),
  );
  if (kind === 'edit' && !fields.length) throw new WorkspaceEditError('配置未变化。');

  if (!after) delete data.services[name];
  else data.services[name] = Object.keys(after.config).length ? after : { use: after.use };
  // Validate the whole declaration, including existing bindings and same-host conflicts.
  const result = validateConfig(data);
  if (!result.valid) {
    const path = result.issues[0]?.path;
    const field =
      path?.[0] === 'services' && path[1] === name && path[2] === 'config' ? path[3] : undefined;
    const properties = after && contracts.get(after.use)?.config.properties;
    const schema =
      field && properties && Object.hasOwn(properties, field) ? properties[field] : undefined;
    const label =
      schema && 'title' in schema && typeof schema.title === 'string' ? `（${schema.title}）` : '';
    throw new WorkspaceEditError(`服务配置${label}未通过校验，请检查字段、端口和同机服务约束。`);
  }
  const yaml = editService(files.yaml.text, name, after);
  if (!isDeepStrictEqual(declaration(yaml), data))
    throw new WorkspaceEditError('无法安全保留原声明，请手动编辑。');
  const preview: ServicePreview = { kind, name, use: after?.use ?? before!.use, fields, targets };
  return { files, yaml, preview };
}

export function previewServiceChange(
  change: ServiceChange,
  revision: string,
  config = DEFAULT_CONFIG,
) {
  return prepare(change, revision, config).preview;
}

export function saveServiceChange(
  change: ServiceChange,
  revision: string,
  config = DEFAULT_CONFIG,
) {
  const { files, yaml } = prepare(change, revision, config);
  const action = { add: '添加服务', edit: '编辑服务', remove: '移除服务' }[change.kind];
  return writeWorkspaceFiles(files, yaml, files.ssh?.text, { action, subject: change.name });
}
