import { LoaderCircle } from 'lucide-react';
import { type ComponentProps, useState } from 'react';
import type { BackupAction, Review } from '../../../shared/operations.ts';
import { Button } from '../../components/button.tsx';
import { ScopeSelect } from '../../components/scope-select.tsx';
import { reference } from '../inventory/inventory.ts';
import { Confirmation } from './confirmation.tsx';
import type { OperationForm } from './operation-form.tsx';
import { BackupSummary, instanceName } from './run-progress.tsx';

type Props = Omit<ComponentProps<typeof OperationForm>, 'scope'> & { scope: BackupAction };

export function BackupForm(props: Props) {
  const { scope } = props;
  const snapshot = scope.kind === 'restore' ? scope.source.id : '';
  return <BackupSelection key={`${scope.kind}:${instanceName(scope)}:${snapshot}`} {...props} />;
}

function matches({ command, plan }: Review, action: BackupAction) {
  if (!('instance' in command) || command.kind !== action.kind) return false;
  const { service, target } = action.instance;
  if (command.instance.service !== service || command.instance.target !== target) return false;
  if (plan.targets.length !== 1 || plan.targets[0] !== target) return false;
  for (const phase of plan.phases) {
    if (phase.service && phase.service !== service) return false;
    if (phase.targets.some((host) => host !== target)) return false;
  }
  return (
    action.kind !== 'restore' ||
    (command.kind === 'restore' &&
      command.source.kind === 'local' &&
      command.source.id === action.source.id &&
      instanceName(command.source) === instanceName(action.source) &&
      command.replace === action.replace)
  );
}

function BackupSelection({ scope, model, enabled, preview, onConfirm }: Props) {
  const [action, setAction] = useState<BackupAction | null>(scope);
  const source = scope.kind === 'restore' ? scope.source : scope;
  const implementation = model.byName.get(source.instance.service)?.use;
  const [originalUse] = useState(implementation);
  if (!action) return <p role="alert">来源或目标实例已失效，请关闭后重新打开恢复操作。</p>;

  const targets = model.instances
    .filter((item) => model.byName.get(item.name)?.use === implementation)
    .map(reference);
  const bound =
    model.byReference.has(instanceName(source)) && targets.includes(instanceName(action));
  // A later binding with the same name must not inherit replacement consent.
  if (action.kind === 'restore' && (!bound || implementation !== originalUse)) setAction(null);
  const ready = enabled && bound && !preview.isPending;
  const review = preview.data && matches(preview.data, action) ? preview.data : undefined;

  return (
    <div className="space-y-4 text-sm sm:space-y-5">
      {action.kind === 'restore' && (
        <div>
          <ScopeSelect
            label="恢复目标"
            options={targets}
            value={instanceName(action)}
            placeholder="请重新选择目标"
            disabled={preview.isPending}
            onValueChange={(value) => {
              const target = model.byReference.get(value);
              if (!target || value === instanceName(action)) return;
              setAction({
                ...action,
                instance: { service: target.name, target: target.target },
                replace: false,
              });
              preview.reset();
            }}
          />
          <p className="mt-2 text-xs text-secondary">
            仅列出同一服务实现的实例。迁移到新主机前，先初始化主机并绑定目标实例，无需部署。
          </p>
        </div>
      )}
      {!review && <BackupSummary command={action} />}
      {action.kind === 'restore' && (
        <label className="flex items-center gap-2 font-medium">
          <input
            type="checkbox"
            className="size-4 shrink-0 cursor-pointer accent-primary"
            checked={action.replace}
            disabled={preview.isPending}
            onChange={({ currentTarget }) => {
              setAction({ ...action, replace: currentTarget.checked });
              preview.reset();
            }}
          />
          允许停机替换已有实例
        </label>
      )}
      {!bound && <p role="alert">来源或目标实例已失效，请重新选择。</p>}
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
          <Button variant="primary" disabled={!ready} onClick={() => preview.mutate(action)}>
            {preview.isPending && <LoaderCircle className="motion-safe:animate-spin" />}预览计划
          </Button>
        </div>
      )}
    </div>
  );
}
