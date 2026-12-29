import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_CONFIG } from '../paths.ts';
import {
  checkRevision,
  readWorkspaceFiles,
  writeWorkspaceFiles,
  declaration,
  WorkspaceEditError,
} from './workspace-files.ts';
import { validChange, type HostChange, type HostList, type HostPreview } from './host-types.ts';
import { editTargets } from './declaration-yaml.ts';
import { inputIssue } from './plain-data.ts';
import { changeHost, inspectHost } from './ssh-hosts.ts';

export function listHosts(config = DEFAULT_CONFIG): HostList {
  const { yaml, ssh, revision } = readWorkspaceFiles(config);
  const { targets } = declaration(yaml.text);
  return {
    revision,
    hasSshConfig: !!ssh,
    hosts: Object.entries(targets).map(([alias, bindings]) => {
      const { mode, connection } = inspectHost(ssh?.text ?? '', alias);
      return { alias, instances: bindings.length, mode, connection };
    }),
  };
}

function prepare(change: HostChange, revision: string, config: string) {
  if (inputIssue(change, true) || !validChange(change))
    throw new WorkspaceEditError(
      '请检查主机别名、地址、用户和端口。私钥路径须以 / 或 ~/ 开头且不含空格。',
    );
  const files = readWorkspaceFiles(config);
  checkRevision(files.revision, revision);
  const { alias, kind } = change;
  const data = declaration(files.yaml.text);
  // OpenSSH matches Host patterns without regard to case.
  const matches = Object.keys(data.targets).filter(
    (name) => name.toLowerCase() === alias.toLowerCase(),
  );
  if (kind === 'add') {
    if (matches.length) throw new WorkspaceEditError('该主机别名已存在。');
    data.targets[alias] = [];
  } else {
    if (!matches.includes(alias)) throw new WorkspaceEditError('该主机不在部署声明中。');
    if (matches.length > 1)
      throw new WorkspaceEditError('多个主机别名仅大小写不同，请先手动消除歧义。');
    if (kind === 'remove') {
      if (data.targets[alias]!.length)
        throw new WorkspaceEditError('请先解除主机上的所有服务实例绑定。');
      delete data.targets[alias];
    }
  }

  const yaml = kind === 'edit' ? files.yaml.text : editTargets(files.yaml.text, alias, kind);
  if (!isDeepStrictEqual(declaration(yaml), data))
    throw new WorkspaceEditError('无法安全保留原声明，请手动编辑。');

  const original = files.ssh?.text;
  const { mode, connection: before } = inspectHost(original ?? '', alias);
  const reuse = kind === 'add' && !change.connection;
  if (mode === 'readonly' && !reuse)
    throw new WorkspaceEditError('该 SSH 配置无法安全修改，请手动编辑。');
  if (kind === 'add' && change.connection && mode === 'local')
    throw new WorkspaceEditError('已有同名 SSH 配置，请选择复用。');
  const after = kind === 'remove' ? undefined : (change.connection ?? before);
  if (kind === 'edit' && isDeepStrictEqual(before, after))
    throw new WorkspaceEditError('连接配置未变化。');
  let ssh = original;
  if (!reuse && (before || after)) {
    ssh = changeHost(original ?? '', alias, after);
    const updated = inspectHost(ssh, alias);
    if (updated.mode === 'readonly' || !isDeepStrictEqual(updated.connection, after))
      throw new WorkspaceEditError('无法安全更新 SSH 配置，请手动编辑。');
  }
  const preview: HostPreview = {
    alias,
    kind,
    before: reuse ? undefined : before,
    after: reuse ? undefined : after,
    ssh: ssh === original ? 'keep' : !after ? 'remove' : before ? 'update' : 'create',
    createsSshConfig: original === undefined && ssh !== undefined,
  };
  return { preview, files, yaml, ssh };
}

export function previewHostChange(change: HostChange, revision: string, config = DEFAULT_CONFIG) {
  return prepare(change, revision, config).preview;
}

export function saveHostChange(change: HostChange, revision: string, config = DEFAULT_CONFIG) {
  const { files, yaml, ssh } = prepare(change, revision, config);
  const action = { add: '添加主机', edit: '修改主机', remove: '移除主机' }[change.kind];
  return writeWorkspaceFiles(files, yaml, ssh, { action, subject: change.alias });
}
