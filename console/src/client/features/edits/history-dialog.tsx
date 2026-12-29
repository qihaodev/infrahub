import type { WorkspaceHistory, WorkspaceRestorePreview } from '@infrahub/infra';
import { use, useState } from 'react';
import { request } from '../../api.ts';
import { ExecutionContext } from '../operations/use-execution.ts';
import { EditDialog } from './edit-dialog.tsx';
import { useDraft } from './editor.ts';

const actions = { keep: '保留', create: '创建', replace: '替换', remove: '移除' };
function timestamp(time: number) {
  return new Date(time).toLocaleString('zh-CN', { hour12: false });
}
function counts(summary: WorkspaceRestorePreview['summary'] | null) {
  return summary
    ? `${summary.hosts} 台主机 · ${summary.services} 个服务 · ${summary.instances} 个实例`
    : '仅 SSH 配置';
}

export function HistoryDialog({ onClose }: { onClose: () => void }) {
  const { busy } = use(ExecutionContext)!;
  const { draft, error } = useDraft((signal) =>
    request<WorkspaceHistory>('/history', undefined, signal),
  );
  const [selected, setSelected] = useState('');
  const [stale, setStale] = useState(false);
  const sshOnly = draft?.versions.find((version) => version.id === selected)?.sshOnly;
  return (
    <EditDialog
      resource="history"
      title="配置历史"
      description="保留最近 10 个本地版本。恢复只修改配置文件，不会执行部署或恢复服务数据。"
      confirmLabel={sshOnly ? '确认仅恢复 SSH 配置' : '确认恢复配置'}
      revision={draft?.revision}
      loadError={error}
      disabled={busy}
      ready={!!selected}
      stale={stale}
      onConflict={() => setStale(true)}
      onClose={onClose}
      readChange={() => ({ id: selected })}
      renderPreview={({ time, label, summary, declaration, ssh }) => (
        <div className="space-y-2">
          <p className="font-medium">恢复到 {timestamp(time)}</p>
          <p className="wrap-anywhere">{label}</p>
          {sshOnly ? (
            <p role="alert">此版本的部署声明缺失或无效，仅恢复 SSH 配置，当前部署声明不变。</p>
          ) : (
            <p>{counts(summary)}</p>
          )}
          <p>
            {actions[declaration]}部署声明 · {actions[ssh]} ssh_config
          </p>
          {ssh !== 'keep' && (
            <p className="rounded-lg bg-amber-500/10 p-3" role="alert">
              {ssh === 'remove'
                ? '此版本没有相邻的 ssh_config。移除当前文件后，整个工作区将使用系统默认 SSH 配置。'
                : '这会改变整个工作区的 SSH 连接配置，请在下次操作前核对主机地址和身份。'}
            </p>
          )}
        </div>
      )}
    >
      {() =>
        draft && (
          <div className="max-h-[45dvh] divide-y overflow-y-auto rounded-lg border">
            {!draft.versions.length && (
              <p className="p-4 text-secondary">暂无配置历史。在控制台保存配置后会自动保留版本。</p>
            )}
            {draft.versions.map((version) => (
              <label
                key={version.id}
                className="flex items-center gap-3 p-3 hover:bg-muted has-disabled:text-secondary"
              >
                <input
                  className="accent-primary"
                  type="radio"
                  name="version"
                  disabled={version.unavailable || version.current || stale}
                  checked={selected === version.id}
                  onChange={() => setSelected(version.id)}
                />
                <span className="min-w-0 wrap-anywhere">
                  <span className="font-medium tabular-nums">
                    {timestamp(version.time)}
                    {version.current && (version.sshOnly ? ' · SSH 未变化' : ' · 当前版本')}
                  </span>
                  <span className="mt-1 block">{version.label}</span>
                  <span className="mt-1 block text-xs text-secondary">
                    {version.unavailable
                      ? '版本损坏或声明不兼容'
                      : `${counts(version.summary)} · ${version.hasSsh ? '含' : '无'} ssh_config`}
                  </span>
                </span>
              </label>
            ))}
          </div>
        )
      }
    </EditDialog>
  );
}
