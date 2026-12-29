import { Play } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { connectionHosts, type Review } from '../../../shared/operations.ts';
import { Button } from '../../components/button.tsx';
import { BackupSummary, instanceName, phaseLabel } from './run-progress.tsx';
import type { Confirm } from './use-execution.ts';

const confirmLabels = {
  check: '确认检查',
  bootstrap: '确认初始化',
  deploy: '确认部署',
  backup: '确认备份',
  'backup-pull': '确认下载',
  restore: '确认恢复',
};

export function Confirmation({
  review,
  ready,
  onReset,
  onConfirm,
}: {
  review: Review;
  ready: boolean;
  onReset: () => void;
  onConfirm: Confirm;
}) {
  const { command } = review;
  const replacement = command.kind === 'restore' && command.replace ? instanceName(command) : '';
  const [typedName, setTypedName] = useState('');
  const hosts = connectionHosts(review.plan, review.dependencies);
  const multiple = hosts.length > 1;
  const [selected, setSelected] = useState<string[]>([]);
  const allSelected = selected.length === hosts.length;
  const needsPassword = selected.length > 0;
  const password = useRef<HTMLInputElement>(null);
  const [hasPassword, setHasPassword] = useState(false);

  // Keep the secret only in the input, scoped to this preview and host selection.
  useLayoutEffect(() => {
    const input = password.current;
    return () => {
      if (input) input.value = '';
    };
  }, [selected]);

  function selectHosts(next: string[]) {
    setSelected(next);
    setHasPassword(false);
  }

  function confirm() {
    if (!needsPassword) {
      onConfirm(review.id);
      return;
    }
    const input = password.current;
    if (!input?.value) return;
    const value = input.value;
    input.value = '';
    onConfirm(review.id, { hosts: selected, password: value });
  }

  return (
    <>
      <Plan review={review} hosts={hosts} />
      <fieldset className="min-w-0 space-y-2.5" aria-label="SSH 密码">
        {multiple && (
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold">本次使用 SSH 密码</h3>
            <button
              type="button"
              className="rounded px-1 py-0.5 text-accent hover:underline"
              onClick={() => selectHosts(allSelected ? [] : hosts)}
            >
              {allSelected ? '取消全选' : '全选'}
            </button>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {hosts.map((host) => (
            <label
              key={host}
              className={`flex cursor-pointer items-center gap-2 ${
                multiple
                  ? 'rounded-lg border px-3 py-2 hover:bg-muted has-checked:border-accent has-checked:bg-accent/5'
                  : 'font-medium'
              }`}
            >
              <input
                type="checkbox"
                className="size-4 shrink-0 cursor-pointer accent-primary"
                checked={selected.includes(host)}
                onChange={({ currentTarget }) =>
                  selectHosts(
                    currentTarget.checked
                      ? [...selected, host]
                      : selected.filter((name) => name !== host),
                  )
                }
              />
              {multiple ? host : `为 ${host} 使用 SSH 密码`}
            </label>
          ))}
        </div>
        {needsPassword && (
          <input
            ref={password}
            type="password"
            aria-label="SSH 登录密码"
            autoComplete="off"
            required
            placeholder={
              selected.length > 1
                ? '所选主机共用的 SSH 密码（不保存）'
                : 'SSH 密码（仅本次，不保存）'
            }
            className="field w-full text-foreground"
            onChange={({ currentTarget }) => setHasPassword(currentTarget.value !== '')}
          />
        )}
        <p className="text-xs leading-relaxed text-secondary">
          未勾选的主机沿用 SSH 配置。首次连接请在终端核对指纹。
          {needsPassword && '密码不用于 sudo。如有跳板机，请为跳板机配置密钥，避免误传密码。'}
        </p>
      </fieldset>
      {replacement && (
        <label className="block space-y-2 wrap-anywhere">
          <span>请输入实例全名 {replacement} 确认停机替换</span>
          <input
            className="field w-full text-foreground"
            autoComplete="off"
            required
            value={typedName}
            onChange={({ currentTarget }) => setTypedName(currentTarget.value)}
          />
        </label>
      )}
      <div className="flex justify-end gap-3 border-t pt-3 sm:pt-5">
        <Button onClick={onReset}>重新选择</Button>
        <Button
          variant="primary"
          disabled={!ready || typedName !== replacement || (needsPassword && !hasPassword)}
          onClick={confirm}
        >
          <Play />
          {confirmLabels[review.command.kind]}
        </Button>
      </div>
    </>
  );
}

function Plan({ review, hosts }: { review: Review; hosts: readonly string[] }) {
  const { plan, command } = review;
  const targets = new Set(plan.targets);
  const additionalHosts = hosts.filter((host) => !targets.has(host));
  const changes = plan.phases
    .filter((phase) => phase.operation === 'deploy')
    .reduce((count, phase) => count + phase.targets.length, 0);
  return (
    <section className="space-y-3">
      {'instance' in command && (
        <BackupSummary command={command} dependencies={review.dependencies} />
      )}
      <h3 className="font-semibold">
        执行计划 · {plan.targets.length} 台目标主机{changes > 0 && ` · 部署 ${changes} 个实例`}
      </h3>
      {additionalHosts.length > 0 && (
        <p className="text-secondary">
          {command.kind === 'restore' ? '还涉及以下依赖主机' : '还会连接以下主机检查依赖'}：
          {additionalHosts.join('、')}
        </p>
      )}
      <ol className="divide-y rounded-lg border">
        {plan.phases.map((phase, index) => (
          <li key={index} className="flex flex-wrap items-center gap-2 px-3 py-3">
            <span className="badge font-mono">{index + 1}</span>
            <span>{phaseLabel(phase)}</span>
            <span className="ml-auto text-secondary">{phase.targets.join('、')}</span>
          </li>
        ))}
      </ol>
      {command.kind === 'deploy' &&
        plan.phases.some(({ operation }) => operation === 'dependency-check') && (
          <p className="rounded-lg bg-amber-500/10 p-3 leading-relaxed">
            未选中的依赖仅检查就绪性，不会部署或升级。部署时可能在依赖方创建或更新关联记录。
          </p>
        )}
    </section>
  );
}
