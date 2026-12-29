import { ChevronRight, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Button } from '../components/button.tsx';
import { useWorkspace } from '../features/inventory/details.tsx';
import { ServiceDialog } from '../features/services/service-dialog.tsx';
import type { ServiceEdit } from '../features/services/services.ts';
import { useWorkspaceSync } from '../layout/workspace-sync.tsx';

export function Services() {
  const { model, inspect, editInstance, actionsDisabled: disabled } = useWorkspace();
  const { refresh, isFetching } = useWorkspaceSync();
  const [edit, setEdit] = useState<ServiceEdit & { snapshot: string }>();

  return (
    <>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">逻辑服务</h1>
          <p className="mt-1.5 text-sm text-secondary">
            同一服务的实例共享配置。点击「编辑配置」将读取该服务的原始配置。
          </p>
        </div>
        <div className="flex gap-2">
          <Button onClick={() => refresh()} disabled={isFetching}>
            <RefreshCw className={isFetching ? 'animate-spin' : ''} />
            刷新声明
          </Button>
          <Button
            variant="primary"
            disabled={disabled}
            onClick={() => setEdit({ kind: 'add', snapshot: model.revision })}
          >
            添加服务
          </Button>
        </div>
      </div>
      {!model.services.length && (
        <p className="panel p-10 text-center text-sm text-secondary">当前声明尚未添加服务。</p>
      )}
      <div className="host-grid grid gap-4">
        {model.services.map(({ name, use: implementation, description }) => {
          const count = model.instances.filter((item) => item.name === name).length;
          const selection = { name, use: implementation, snapshot: model.revision };
          return (
            <article key={name} className="panel flex min-w-0 flex-col">
              <button
                className="flex flex-1 flex-col gap-4 rounded-t-xl p-5 text-left transition-colors hover:bg-muted"
                onClick={() => inspect({ name })}
              >
                <span className="flex w-full items-center gap-3 font-semibold">
                  {name}
                  <ChevronRight className="ml-auto size-4 shrink-0 text-secondary" />
                </span>
                <span className="text-sm leading-relaxed text-secondary">{description}</span>
                <span className="mt-auto flex w-full flex-wrap items-center justify-between gap-2 text-xs text-secondary">
                  <span className="badge font-mono">{implementation}</span>
                  {count ? `${count} 个实例` : '未绑定'}
                </span>
              </button>
              <div
                role="group"
                aria-label={`${name} 操作`}
                className="flex flex-wrap items-center justify-end gap-1 border-t px-3 py-2 [&>button]:px-2"
              >
                {count > 0 && (
                  <span className="mr-auto pl-2 text-xs text-secondary">移除前需先解绑实例。</span>
                )}
                <Button
                  variant="ghost"
                  disabled={disabled || count === model.hosts.length}
                  onClick={() => editInstance({ kind: 'add', name })}
                >
                  添加实例
                </Button>
                <Button
                  variant="ghost"
                  disabled={disabled}
                  onClick={() => setEdit({ kind: 'edit', ...selection })}
                >
                  编辑配置
                </Button>
                <Button
                  variant="ghost"
                  disabled={disabled || count > 0}
                  onClick={() => setEdit({ kind: 'remove', ...selection })}
                >
                  移除
                </Button>
              </div>
            </article>
          );
        })}
      </div>
      {edit && (
        <ServiceDialog
          edit={edit}
          disabled={disabled}
          stale={edit.snapshot !== model.revision}
          onClose={() => setEdit(undefined)}
        />
      )}
    </>
  );
}
