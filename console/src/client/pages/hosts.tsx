import type { ManagedHost } from '@infrahub/infra';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { use, useState } from 'react';
import { Button } from '../components/button.tsx';
import { HostDialog, type HostEdit } from '../features/hosts/host-dialog.tsx';
import { hostsQuery } from '../features/hosts/hosts.ts';
import { inventoryQuery } from '../features/inventory/inventory.ts';
import { ExecutionContext } from '../features/operations/use-execution.ts';
import { useWorkspaceSync } from '../layout/workspace-sync.tsx';

export function Hosts() {
  const { data, error, isFetching } = useQuery(hostsQuery);
  const { refresh } = useWorkspaceSync();
  const inventory = useQuery(inventoryQuery);
  const { busy } = use(ExecutionContext)!;
  const [edit, setEdit] = useState<HostEdit>();
  const disabled = busy || isFetching || !!error || inventory.isFetching || inventory.isError;

  return (
    <>
      <div className="mb-6 flex items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">主机管理</h1>
          <p className="mt-1.5 text-sm text-secondary">管理当前声明中的主机和 SSH 连接。</p>
        </div>
        <Button
          variant="primary"
          disabled={!data || disabled}
          onClick={() => data && setEdit({ kind: 'add', revision: data.revision })}
        >
          添加主机
        </Button>
      </div>
      {error && (
        <div
          role="alert"
          className="panel mb-5 flex flex-wrap items-center justify-between gap-3 p-5 text-sm"
        >
          {error.message}
          <Button disabled={isFetching || inventory.isFetching} onClick={() => refresh()}>
            重新加载
          </Button>
        </div>
      )}
      {!data && !error && (
        <p role="status" className="text-sm text-secondary">
          正在加载主机…
        </p>
      )}
      {data && !data.hosts.length && (
        <p className="panel p-10 text-center text-sm text-secondary">当前声明尚未添加主机。</p>
      )}
      {data && data.hosts.length > 0 && (
        <div className="panel">
          <table className="block w-full table-fixed text-left text-sm md:table">
            <thead className="hidden text-xs text-secondary md:table-header-group">
              <tr className="[&>th]:px-3 [&>th]:py-4 [&>th]:font-medium">
                <th>别名</th>
                <th>地址</th>
                <th className="w-18">端口</th>
                <th className="w-[13%]">用户</th>
                <th className="w-16">实例</th>
                <th className="w-60">操作</th>
              </tr>
            </thead>
            <tbody className="block md:table-row-group">
              {data.hosts.map((host) => (
                <HostRow
                  key={host.alias}
                  host={host}
                  disabled={disabled}
                  onEdit={(kind) => setEdit({ kind, host, revision: data.revision })}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && (
        <HostDialog
          edit={edit}
          stale={data?.revision !== edit.revision}
          disabled={disabled}
          onConflict={refresh}
          onClose={() => setEdit(undefined)}
        />
      )}
    </>
  );
}

function HostRow({
  host,
  disabled,
  onEdit,
}: {
  host: ManagedHost;
  disabled: boolean;
  onEdit: (kind: 'edit' | 'remove') => void;
}) {
  const { alias, connection, instances, mode } = host;
  const { newOperation } = use(ExecutionContext)!;
  const readonly = mode === 'readonly';
  return (
    <tr className="grid grid-cols-3 gap-3 border-t p-4 first:max-md:border-0 md:table-row md:[&>*]:px-3 md:[&>*]:py-3">
      <th scope="row" className="col-span-full font-semibold">
        <Link
          to="/hosts/$target"
          params={{ target: alias }}
          className="text-accent hover:underline"
        >
          {alias}
        </Link>
      </th>
      <td className="col-span-full">
        <span className="mr-2 text-secondary md:hidden">地址</span>
        {connection?.hostname ?? (mode === 'external' ? '沿用 SSH 配置' : '—')}
      </td>
      <td>
        <span className="block text-xs text-secondary md:hidden">端口</span>
        {connection?.port ?? '—'}
      </td>
      <td>
        <span className="block text-xs text-secondary md:hidden">用户</span>
        {connection?.user ?? '—'}
      </td>
      <td>
        <span className="block text-xs text-secondary md:hidden">实例</span>
        {instances}
      </td>
      <td className="col-span-full">
        <div
          role="group"
          aria-label={`${alias} 操作`}
          className="-mx-2 flex flex-wrap items-center gap-1 [&>button]:px-2"
        >
          <Button
            variant="ghost"
            aria-label="主机检查"
            disabled={disabled}
            onClick={() => newOperation({ kind: 'check', target: alias })}
          >
            检查
          </Button>
          <Button
            variant="ghost"
            aria-label="主机初始化"
            disabled={disabled}
            onClick={() => newOperation({ kind: 'bootstrap', target: alias })}
          >
            初始化
          </Button>
          {!readonly && (
            <>
              <Button variant="ghost" disabled={disabled} onClick={() => onEdit('edit')}>
                编辑连接
              </Button>
              <Button
                variant="ghost"
                aria-label="移除主机"
                disabled={disabled || instances > 0}
                onClick={() => onEdit('remove')}
              >
                移除
              </Button>
            </>
          )}
        </div>
        {readonly ? (
          <p className="text-xs text-secondary">SSH 配置只读，请手动处理。</p>
        ) : instances > 0 ? (
          <p className="text-xs text-secondary">移除前需先解绑实例。</p>
        ) : null}
      </td>
    </tr>
  );
}
