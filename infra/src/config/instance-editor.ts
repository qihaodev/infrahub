import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import { Type, type Static } from 'typebox';
import { DEFAULT_CONFIG } from '../paths.ts';
import { contracts } from '../services/registry.ts';
import { reference, serviceName, SSH_ALIAS, type Instance } from './declaration.ts';
import { editBinding } from './declaration-yaml.ts';
import { inputIssue } from './plain-data.ts';
import { bindings, validateConfig } from './validation.ts';
import {
  checkRevision,
  declaration,
  readWorkspaceFiles,
  WorkspaceEditError,
  writeWorkspaceFiles,
} from './workspace-files.ts';

const identity = { name: serviceName, target: Type.String({ pattern: SSH_ALIAS.source }) };
const request = Type.Union([
  Type.Object(
    {
      ...identity,
      kind: Type.Union([Type.Literal('add'), Type.Literal('edit')]),
      dependencies: Type.Record(serviceName, reference, { additionalProperties: false }),
    },
    { additionalProperties: false },
  ),
  Type.Object({ ...identity, kind: Type.Literal('remove') }, { additionalProperties: false }),
]);
export type InstanceChange = Static<typeof request>;
export type InstancePreview = {
  kind: InstanceChange['kind'];
  name: string;
  target: string;
  use: string;
  before?: Instance['dependencies'];
  after?: Instance['dependencies'];
};
const validRequest = new Ajv({ ownProperties: true }).compile<InstanceChange>(request);

export type InstanceEditor = {
  revision: string;
  hosts: string[];
  services: {
    name: string;
    use: string;
    roles: { role: string; use: string; candidates: string[] }[];
  }[];
  instances: Instance[];
};

export function openInstanceEditor(config = DEFAULT_CONFIG): InstanceEditor {
  const { revision, yaml } = readWorkspaceFiles(config);
  const { targets, services } = bindings(declaration(yaml.text));
  const instances = [...targets.values()].flat();
  const providers = new Map<string, string[]>();
  for (const { name, target } of instances) {
    const { use } = services.get(name)!;
    const candidates = providers.get(use) ?? [];
    candidates.push(`${name}@${target}`);
    providers.set(use, candidates);
  }
  return {
    revision,
    hosts: [...targets.keys()],
    instances,
    services: Array.from(services, ([name, { use }]) => ({
      name,
      use,
      roles: Object.entries(contracts.get(use)!.dependencies).map(([role, expected]) => ({
        role,
        use: expected,
        candidates: providers.get(expected) ?? [],
      })),
    })),
  };
}

function prepare(change: InstanceChange, revision: string, config: string) {
  if (inputIssue(change) || !validRequest(change))
    throw new WorkspaceEditError('请检查主机、逻辑服务和完整的依赖实例引用。');
  const files = readWorkspaceFiles(config);
  checkRevision(files.revision, revision);
  const data = declaration(files.yaml.text);
  const { targets, services } = bindings(data);
  const { kind, name, target } = change;
  const instances = targets.get(target);
  const service = services.get(name);
  if (!instances || !service) throw new WorkspaceEditError('服务或主机未声明，请刷新后重试。');
  const index = instances.findIndex((item) => item.name === name);
  if (kind === 'add' && index !== -1) throw new WorkspaceEditError('该主机已绑定此服务。');
  if (kind !== 'add' && index === -1) throw new WorkspaceEditError('未找到要修改的实例。');
  const before = instances[index]?.dependencies;
  const after = change.kind === 'remove' ? undefined : change.dependencies;
  if (kind === 'edit' && isDeepStrictEqual(before, after))
    throw new WorkspaceEditError('依赖未变化。');

  // Match the declaration's shorthand only for instances with no dependency roles.
  const next = after && (Object.keys(after).length ? { [name]: after } : name);
  const entries = data.targets[target]!;
  if (next === undefined) entries.splice(index, 1);
  else if (index === -1) entries.push(next);
  else entries[index] = next;
  const result = validateConfig(data);
  if (!result.valid) {
    if (kind === 'remove')
      throw new WorkspaceEditError('仍有实例依赖此实例，请先修改或解除引用方的绑定。');
    const dependency = result.issues.some((issue) => issue.path[0] === 'targets');
    throw new WorkspaceEditError(
      dependency
        ? '依赖无效。请为每个角色选择类型匹配的已绑定实例，且不能形成循环。'
        : '该主机上的服务配置存在冲突，请检查端口和同机服务约束。',
    );
  }
  const yaml = editBinding(files.yaml.text, target, index, next);
  if (!isDeepStrictEqual(declaration(yaml), data))
    throw new WorkspaceEditError('无法安全保留原声明，请手动编辑。');
  const preview: InstancePreview = { kind, name, target, use: service.use, before, after };
  return { preview, files, yaml };
}

export function previewInstanceChange(
  change: InstanceChange,
  revision: string,
  config = DEFAULT_CONFIG,
) {
  return prepare(change, revision, config).preview;
}

export function saveInstanceChange(
  change: InstanceChange,
  revision: string,
  config = DEFAULT_CONFIG,
) {
  const { files, yaml } = prepare(change, revision, config);
  const action = { add: '绑定实例', edit: '修改依赖', remove: '解除绑定' }[change.kind];
  return writeWorkspaceFiles(files, yaml, files.ssh?.text, {
    action,
    subject: `${change.name}@${change.target}`,
  });
}
