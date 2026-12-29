import { DEFAULT_CONFIG } from '../paths.ts';
import { listInstances } from './validation.ts';
import {
  WorkspaceEditError,
  checkRevision,
  declaration,
  readRecoveryTarget,
  writeWorkspaceFiles,
} from './workspace-files.ts';
import { loadVersions } from './workspace-history.ts';

function describe(yaml: string) {
  const data = declaration(yaml);
  return {
    hosts: Object.keys(data.targets).length,
    services: Object.keys(data.services).length,
    instances: listInstances(data).length,
  };
}

function recoveryPoint(history: ReturnType<typeof loadVersions>, id: string) {
  if (!history.ids.includes(id))
    throw new WorkspaceEditError('历史版本已失效，请重新选择。', 'conflict');
  // Never salvage SSH from a damaged archive. Only a verified pair can fall back to SSH alone.
  const { yaml, ssh, label } = history.read(id);
  const time = Number(id.slice(0, 13));
  if (yaml !== null) {
    try {
      return { yaml, ssh, label, time, summary: describe(yaml) };
    } catch (error) {
      if (!(error instanceof WorkspaceEditError)) throw error;
    }
  }
  if (ssh === null) throw new WorkspaceEditError('此版本没有可恢复的配置。');
  return { yaml: null, ssh, label, time, summary: null };
}

export function listWorkspaceHistory(config = DEFAULT_CONFIG) {
  const files = readRecoveryTarget(config);
  const history = loadVersions(files.config);
  const versions = history.ids.map((id) => {
    try {
      const { yaml, ssh, label, time, summary } = recoveryPoint(history, id);
      const sshOnly = yaml === null;
      const current =
        (sshOnly || yaml === files.yaml?.text) && (ssh ?? undefined) === files.ssh?.text;
      return { id, time, label, current, sshOnly, summary, hasSsh: ssh !== null };
    } catch {
      return { id, time: Number(id.slice(0, 13)), label: '不可用版本', unavailable: true as const };
    }
  });
  return { revision: files.revision, versions };
}

export type WorkspaceHistory = ReturnType<typeof listWorkspaceHistory>;
export type WorkspaceRestore = { id: string };

function prepare(change: WorkspaceRestore, revision: string, config: string) {
  if (!change || typeof change.id !== 'string' || Object.keys(change).length !== 1)
    throw new WorkspaceEditError('请选择有效的历史版本。');
  const files = readRecoveryTarget(config);
  checkRevision(files.revision, revision);
  const point = recoveryPoint(loadVersions(files.config), change.id);
  const { time, label, summary, ssh } = point;
  const yaml = point.yaml ?? files.yaml?.text;
  if (yaml === undefined) throw new WorkspaceEditError('此版本仅含 SSH 配置，请先恢复部署声明。');
  if (point.yaml === null) declaration(yaml);
  const declarationAction = yaml === files.yaml?.text ? 'keep' : files.yaml ? 'replace' : 'create';
  const sshAction =
    (ssh ?? undefined) === files.ssh?.text
      ? 'keep'
      : ssh === null
        ? 'remove'
        : files.ssh
          ? 'replace'
          : 'create';
  if (declarationAction === 'keep' && sshAction === 'keep')
    throw new WorkspaceEditError('配置未变化。');
  const preview = { time, label, summary, declaration: declarationAction, ssh: sshAction } as const;
  return { files, yaml, ssh: ssh ?? undefined, preview };
}

export function previewWorkspaceRestore(
  change: WorkspaceRestore,
  revision: string,
  config = DEFAULT_CONFIG,
) {
  return prepare(change, revision, config).preview;
}
export type WorkspaceRestorePreview = ReturnType<typeof previewWorkspaceRestore>;

export function restoreWorkspace(
  change: WorkspaceRestore,
  revision: string,
  config = DEFAULT_CONFIG,
) {
  const { files, yaml, ssh, preview } = prepare(change, revision, config);
  return writeWorkspaceFiles(files, yaml, ssh, {
    action: preview.summary ? '恢复配置' : '恢复 SSH 配置',
  });
}
