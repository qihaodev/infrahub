import { skipToken, useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { use, useState } from 'react';
import type { LocalBackup } from '../../shared/operations.ts';
import { Button } from '../components/button.tsx';
import { ScopeSelect } from '../components/scope-select.tsx';
import { request } from '../api.ts';
import { useWorkspace } from '../features/inventory/details.tsx';
import { ExecutionContext } from '../features/operations/use-execution.ts';
import { Heading } from '../layout/shell.tsx';

function formatSize(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return `${bytes.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} ${units[index]}`;
}

export function Backups() {
  const { model, actionsDisabled } = useWorkspace();
  const { connected, job, newOperation } = use(ExecutionContext)!;
  const [selection, setSelection] = useState('');
  const binding = model.byReference.get(selection);
  if (selection && !binding) setSelection('');

  const instance = binding && { service: binding.name, target: binding.target };
  const disabled = !connected || actionsDisabled || !instance;
  const snapshots = useQuery({
    queryKey: ['backups', instance, job?.id, job?.status],
    queryFn: disabled
      ? skipToken
      : ({ signal }) =>
          request<LocalBackup[]>(`/backups?${new URLSearchParams(instance)}`, undefined, signal),
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    refetchOnWindowFocus: false,
  });

  return (
    <>
      <Heading
        title="备份管理"
        subtitle="先在远端创建备份，再下载到本机。恢复时可选择原实例，或迁移到使用同一服务实现的其他实例。"
      />
      <div className="panel flex flex-col gap-3 p-4 text-sm md:flex-row md:items-end">
        <div className="min-w-0 flex-1">
          <ScopeSelect
            label="服务实例"
            options={[...model.byReference.keys()]}
            value={selection}
            placeholder={model.instances.length ? '请选择实例' : '暂无已绑定实例'}
            disabled={!model.instances.length || !connected || actionsDisabled}
            onValueChange={setSelection}
          />
        </div>
        <Button
          variant="primary"
          disabled={disabled}
          onClick={() => instance && newOperation({ kind: 'backup', instance })}
        >
          创建远端备份
        </Button>
        <Button
          disabled={disabled}
          onClick={() => instance && newOperation({ kind: 'backup-pull', instance })}
        >
          增量下载全部
        </Button>
      </div>
      <section className="panel mt-5 divide-y text-sm">
        <div className="flex items-center justify-between gap-2 p-4">
          <h2 className="font-semibold">本地快照</h2>
          <Button disabled={disabled || snapshots.isFetching} onClick={() => snapshots.refetch()}>
            <RefreshCw className={snapshots.isFetching ? 'animate-spin' : ''} />
            刷新快照
          </Button>
        </div>
        {!connected ? (
          <p className="p-4 text-secondary" role="status">
            连接已断开，等待重连。
          </p>
        ) : !instance ? (
          <p className="p-4 text-secondary">请选择已绑定的实例查看快照。</p>
        ) : actionsDisabled || snapshots.isFetching ? (
          <p className="p-4 text-secondary" role="status">
            等待刷新快照…
          </p>
        ) : snapshots.isError ? (
          <p className="p-4 break-words text-red-600" role="alert">
            {snapshots.error.message}
          </p>
        ) : !snapshots.data?.length ? (
          <p className="p-4 text-secondary">暂无本地快照，可从远端增量下载。</p>
        ) : (
          snapshots.data.map(({ id, time, bytes }) => (
            <div key={id} className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="min-w-0">
                <p className="font-mono break-all">{id}</p>
                <p className="mt-1 flex flex-wrap gap-x-4 text-xs text-secondary">
                  <span>{time}</span>
                  <span>{formatSize(bytes)}</span>
                </p>
              </div>
              <Button
                onClick={() =>
                  newOperation({
                    kind: 'restore',
                    instance,
                    source: { kind: 'local', id, instance },
                    replace: false,
                  })
                }
              >
                恢复
              </Button>
            </div>
          ))
        )}
      </section>
    </>
  );
}
