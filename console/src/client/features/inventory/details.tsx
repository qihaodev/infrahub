import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, X } from 'lucide-react';
import { createContext, use, useState, type ReactNode } from 'react';
import { Button } from '../../components/button.tsx';
import { InstanceDialog, type InstanceEdit } from '../instances/instance-dialog.tsx';
import { ExecutionContext } from '../operations/use-execution.ts';
import { inventoryQuery, reference, type Instance, type Model } from './inventory.ts';
import { Management } from './management.tsx';

type Selection = { name: string; target?: string };
const WorkspaceContext = createContext<{
  model: Model;
  inspect: (selection: Selection) => void;
  editInstance: (edit: InstanceEdit) => void;
  actionsDisabled: boolean;
} | null>(null);

export function useWorkspace() {
  return use(WorkspaceContext)!;
}

export function DetailsProvider({ model, children }: { model: Model; children: ReactNode }) {
  const [panel, setPanel] = useState<{ kind: 'inspect'; selection: Selection } | InstanceEdit>();
  const { busy } = use(ExecutionContext)!;
  const { isFetching, isError } = useQuery(inventoryQuery);
  const actionsDisabled = busy || isFetching || isError;
  const inspect = (selection: Selection) => setPanel({ kind: 'inspect', selection });
  const close = () => setPanel(undefined);
  const selection = panel?.kind === 'inspect' ? panel.selection : undefined;
  const service = selection && model.byName.get(selection.name);
  const instance =
    selection?.target && model.byReference.get(`${selection.name}@${selection.target}`);
  const visible = service && (!selection?.target || instance);
  return (
    <WorkspaceContext value={{ model, inspect, editInstance: setPanel, actionsDisabled }}>
      {children}
      {panel && panel.kind !== 'inspect' && <InstanceDialog edit={panel} onClose={close} />}
      <Dialog.Root
        open={Boolean(visible)}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="overlay" />
          {visible && (
            <Dialog.Content
              key={`${service.name}@${selection?.target}`}
              className="fixed inset-y-0 right-0 z-20 w-full max-w-md overflow-auto bg-card p-6 shadow-xl"
            >
              <div className="mb-8 flex items-center justify-between">
                <span className="text-sm text-secondary">
                  {instance ? '实例详情' : '逻辑服务详情'}
                </span>
                <Dialog.Close asChild>
                  <Button variant="ghost" size="icon" aria-label="关闭详情">
                    <X />
                  </Button>
                </Dialog.Close>
              </div>
              <Dialog.Title className="text-xl font-semibold">{service.name}</Dialog.Title>
              <Dialog.Description className="my-4 text-sm leading-6 text-secondary">
                {service.description}
              </Dialog.Description>
              {isError && (
                <p role="alert" className="mb-4 text-sm">
                  声明刷新失败，当前显示上次加载的内容。
                </p>
              )}
              <dl className="grid grid-cols-[90px_1fr] gap-3 rounded-xl bg-muted p-4 text-sm">
                <dt className="text-secondary">服务实现</dt>
                <dd>{service.use}</dd>
                {instance && (
                  <>
                    <dt className="text-secondary">主机</dt>
                    <dd>{instance.target}</dd>
                  </>
                )}
                {service.ports.map(({ key, value }) => (
                  <div
                    key={key}
                    className="col-span-2 flex items-center justify-between border-t pt-3 font-mono text-xs"
                  >
                    <dt>{key}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
              {instance && service.management === true && (
                <fieldset disabled={isError} inert={isError}>
                  <Management service={service.name} target={instance.target} />
                </fieldset>
              )}
              {instance ? (
                <InstanceDetails instance={instance} onClose={close} />
              ) : (
                <ServiceBindings name={service.name} />
              )}
            </Dialog.Content>
          )}
        </Dialog.Portal>
      </Dialog.Root>
    </WorkspaceContext>
  );
}

function ServiceBindings({ name }: { name: string }) {
  const { model, editInstance, actionsDisabled } = useWorkspace();
  const bindings = model.instances.filter((item) => item.name === name);
  const allBound = bindings.length === model.hosts.length;
  return (
    <>
      <Button
        className="mt-5"
        variant="primary"
        disabled={actionsDisabled || allBound}
        onClick={() => editInstance({ kind: 'add', name })}
      >
        添加实例
      </Button>
      {allBound && (
        <p className="mt-2 text-sm text-secondary">
          {model.hosts.length ? '此服务已绑定到所有主机。' : '请先在「主机管理」添加主机。'}
        </p>
      )}
      <Related title="绑定实例" items={bindings.map((item) => ({ id: reference(item) }))} />
    </>
  );
}

function InstanceDetails({ instance, onClose }: { instance: Instance; onClose: () => void }) {
  const { model, editInstance, actionsDisabled } = useWorkspace();
  const { newOperation } = use(ExecutionContext)!;
  const dependencies = Object.entries(instance.dependencies).map(([role, id]) => ({ role, id }));
  const consumers = model.dependencies
    .filter(({ provider }) => provider === reference(instance))
    .map(({ role, consumer }) => ({ role, id: reference(consumer) }));

  function deploy() {
    onClose();
    newOperation({ kind: 'deploy', target: instance.target, service: instance.name });
  }

  return (
    <>
      <div className="mt-5 flex flex-wrap gap-2">
        <Button variant="primary" disabled={actionsDisabled} onClick={deploy}>
          部署实例
        </Button>
        {dependencies.length > 0 && (
          <Button
            disabled={actionsDisabled}
            onClick={() => editInstance({ kind: 'edit', instance })}
          >
            编辑依赖
          </Button>
        )}
        <Button
          disabled={actionsDisabled || consumers.length > 0}
          onClick={() => editInstance({ kind: 'remove', instance })}
        >
          解除绑定
        </Button>
      </div>
      {consumers.length > 0 && (
        <p className="mt-2 text-sm text-secondary">
          其他实例仍在使用此实例，请先调整下方使用方的依赖，再解除绑定。
        </p>
      )}
      <Related title="依赖的实例" items={dependencies} />
      <Related title="使用此实例" items={consumers} />
    </>
  );
}

function Related({ title, items }: { title: string; items: { role?: string; id: string }[] }) {
  const { model, inspect } = useWorkspace();
  return (
    <section className="mt-7 text-sm">
      <h3 className="mb-2 font-semibold">{title}</h3>
      {items.length === 0 && <p className="text-secondary">无</p>}
      {items.map(({ role, id }) => (
        <button
          key={`${role}:${id}`}
          className="flex w-full items-center gap-2 border-b py-3 text-left hover:text-accent"
          onClick={() => inspect(model.byReference.get(id)!)}
        >
          {id}
          <span className="ml-auto text-xs text-secondary">{role}</span>
          <ChevronRight className="size-4 shrink-0" />
        </button>
      ))}
    </section>
  );
}
