import type { UseMutationResult } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { LoaderCircle, Rocket, ScanSearch, Wrench } from 'lucide-react';
import { useState } from 'react';
import type { Action, Review } from '../../../shared/operations.ts';
import { Button } from '../../components/button.tsx';
import { ScopeSelect } from '../../components/scope-select.tsx';
import type { Model } from '../inventory/inventory.ts';
import { Confirmation } from './confirmation.tsx';
import type { Confirm, OperationScope } from './use-execution.ts';

const operations = {
  check: {
    label: '主机检查',
    icon: ScanSearch,
    description: '检查 SSH、主机环境和未选中的依赖，不检测服务运行状态。',
  },
  bootstrap: {
    label: '主机初始化',
    icon: Wrench,
    description: '按需准备 Python、Docker 和 Compose，不部署服务。',
  },
  deploy: {
    label: '服务部署',
    icon: Rocket,
    description: '将按需准备 Python、Docker 和 Compose，并部署选中的实例。失败不会自动回滚。',
  },
};

export function OperationForm({
  scope,
  model,
  enabled,
  preview,
  onConfirm,
}: {
  scope?: OperationScope;
  model: Model;
  enabled: boolean;
  preview: UseMutationResult<Review, Error, Action>;
  onConfirm: Confirm;
}) {
  const { target } = useParams({ strict: false });
  const currentHost = scope?.target ?? target;
  const [kind, setKind] = useState<keyof typeof operations>(scope?.kind ?? 'check');
  const [host, setHost] = useState(
    currentHost && model.hosts.includes(currentHost) ? currentHost : '',
  );
  const [service, setService] = useState(scope?.kind === 'deploy' ? scope.service : '*');
  const targetHost = host === '*' ? undefined : host;
  const filters = { target: targetHost, service: service === '*' ? undefined : service };
  const names = new Set(
    model.instances
      .filter((instance) => !targetHost || instance.target === targetHost)
      .map((instance) => instance.name),
  );
  const validHost = host === '*' || (host !== '' && model.hosts.includes(host));
  const missingService = kind !== 'bootstrap' && service !== '*' && !names.has(service);
  const noInstances = kind === 'deploy' && validHost && !names.size;
  const ready = enabled && validHost && !missingService && !noInstances;
  // The mutation reset can arrive a render after a selection change.
  const command = preview.data?.command;
  const review =
    command?.kind === kind &&
    (command.kind === 'bootstrap'
      ? command.target === targetHost
      : command.filters.target === targetHost && command.filters.service === filters.service)
      ? preview.data
      : undefined;
  return (
    <div className="space-y-4 text-sm sm:space-y-5">
      <fieldset className="min-w-0 space-y-4 sm:space-y-5" disabled={preview.isPending}>
        <div className="grid grid-cols-3 gap-1 sm:gap-3">
          {(['check', 'bootstrap', 'deploy'] as const).map((action) => {
            const { label, icon: Icon } = operations[action];
            return (
              <button
                key={action}
                aria-pressed={action === kind}
                className="flex min-w-0 items-center justify-center gap-2 rounded-lg border py-3 text-xs font-medium aria-pressed:border-accent aria-pressed:bg-accent/5 aria-pressed:text-accent sm:text-sm"
                onClick={() => {
                  setKind(action);
                  preview.reset();
                }}
              >
                <Icon className="hidden size-4 sm:block" />
                {label}
              </button>
            );
          })}
        </div>
        <div className={kind === 'bootstrap' ? 'grid grid-cols-1' : 'grid gap-4 sm:grid-cols-2'}>
          <div className="min-w-0">
            <ScopeSelect
              label="目标主机"
              allLabel="全部主机"
              placeholder="请选择主机"
              options={model.hosts}
              value={validHost ? host : ''}
              disabled={preview.isPending}
              onValueChange={(value) => {
                setHost(value);
                preview.reset();
              }}
            />
          </div>
          {kind !== 'bootstrap' && (
            <div className="min-w-0">
              <ScopeSelect
                label="逻辑服务"
                allLabel="全部服务"
                placeholder="服务不可用，请重新选择"
                options={[...names]}
                value={missingService ? '' : service}
                disabled={preview.isPending}
                onValueChange={(value) => {
                  setService(value);
                  preview.reset();
                }}
              />
            </div>
          )}
        </div>
      </fieldset>
      <p className="text-secondary">{operations[kind].description}</p>
      {noInstances && <p role="alert">所选主机没有可部署的服务实例。</p>}
      {preview.error && (
        <p role="alert" className="text-red-500">
          {preview.error.message}
        </p>
      )}
      {review ? (
        <Confirmation
          key={review.id}
          review={review}
          ready={ready}
          onReset={preview.reset}
          onConfirm={onConfirm}
        />
      ) : (
        <div className="flex justify-end border-t pt-3 sm:pt-5">
          <Button
            variant="primary"
            disabled={!ready || preview.isPending}
            onClick={() =>
              preview.mutate(
                kind === 'bootstrap' ? { kind, target: targetHost } : { kind, filters },
              )
            }
          >
            {preview.isPending && <LoaderCircle className="motion-safe:animate-spin" />}预览计划
          </Button>
        </div>
      )}
    </div>
  );
}
