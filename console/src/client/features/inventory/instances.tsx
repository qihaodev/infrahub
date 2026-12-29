import { ChevronRight, Search } from 'lucide-react';
import { useState } from 'react';
import { Button } from '../../components/button.tsx';
import { ScopeSelect } from '../../components/scope-select.tsx';
import { useWorkspace } from './details.tsx';
import { reference, type Instance, type Service } from './inventory.ts';

function Ports({ service }: { service: Service }) {
  return (
    <span className="font-mono text-xs text-secondary">
      {service.ports.map(({ value }) => value).join(' · ') || '—'}
    </span>
  );
}

export function Instances({ target }: { target?: string }) {
  const { model, editInstance, actionsDisabled } = useWorkspace();
  const [host, setHost] = useState('*');
  const [search, setSearch] = useState('');
  const filter = target ?? (model.hosts.includes(host) ? host : '*');
  const needle = search.trim().toLowerCase();
  const scoped = model.instances.filter((item) => filter === '*' || item.target === filter);
  const instances = scoped.filter((instance) => {
    const service = model.byName.get(instance.name)!;
    return `${reference(instance)} ${service.use}`.toLowerCase().includes(needle);
  });
  const canAdd = model.hosts.length > 0 && model.services.length > 0;
  return (
    <section className="panel overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <h2 className="flex items-center gap-2 font-semibold">
          服务实例<span className="badge">{instances.length}</span>
        </h2>
        <Button
          variant="primary"
          className="md:order-last"
          disabled={actionsDisabled || !canAdd}
          onClick={() => editInstance({ kind: 'add', target: filter === '*' ? undefined : filter })}
        >
          添加实例
        </Button>
        <div className="flex min-w-0 flex-1 justify-end gap-2 max-md:basis-full">
          <label className="field min-w-0 shrink max-md:flex-1 md:w-56">
            <Search className="size-4 shrink-0" />
            <input
              type="search"
              aria-label="搜索实例"
              placeholder="搜索服务、主机…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full min-w-0 text-foreground outline-none"
            />
          </label>
          {!target && model.hosts.length > 0 && (
            <div className="w-30 shrink-0 sm:w-36">
              <ScopeSelect
                label="按主机筛选"
                hideLabel
                allLabel="全部主机"
                options={model.hosts}
                value={filter}
                onValueChange={setHost}
              />
            </div>
          )}
        </div>
      </div>
      <div className="instance-row bg-muted py-2.5 text-xs font-medium text-secondary">
        <span>服务名称</span>
        <span className="hidden sm:block">主机</span>
        <span className="hidden md:block">实现</span>
        <span>声明端口</span>
        <span className="hidden xl:block">依赖实例</span>
      </div>
      {instances.map((instance) => (
        <InstanceRow key={reference(instance)} instance={instance} />
      ))}
      {!instances.length && (
        <div className="flex flex-wrap items-center justify-center gap-3 px-5 py-14 text-center text-sm text-secondary">
          {!model.hosts.length ? (
            '暂无主机，请前往「主机管理」添加主机。'
          ) : !model.services.length ? (
            '暂无逻辑服务，请先在「逻辑服务」添加服务。'
          ) : !scoped.length ? (
            '尚未绑定服务。点击「添加实例」将逻辑服务绑定到主机。'
          ) : (
            <>
              没有匹配的实例
              <button
                className="text-accent hover:underline"
                onClick={() => {
                  setHost('*');
                  setSearch('');
                }}
              >
                清除筛选
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}

function InstanceRow({ instance }: { instance: Instance }) {
  const { model, inspect } = useWorkspace();
  const service = model.byName.get(instance.name)!;
  return (
    <button
      className="instance-row min-h-13 w-full py-3 text-left text-sm hover:bg-muted"
      onClick={() => inspect(instance)}
    >
      <span className="min-w-0 font-medium">
        {instance.name}
        <span className="mt-1 block text-xs font-normal text-secondary sm:hidden">
          {instance.target}
        </span>
      </span>
      <span className="hidden text-[13px] text-secondary sm:block">{instance.target}</span>
      <span className="hidden md:block">
        <span className="badge font-mono">{service.use}</span>
      </span>
      <Ports service={service} />
      <span className="hidden text-xs text-secondary xl:block">
        {Object.values(instance.dependencies).join(', ') || '—'}
      </span>
      <ChevronRight className="size-4 text-secondary" />
    </button>
  );
}
