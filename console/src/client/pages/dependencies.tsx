import { ArrowRight } from 'lucide-react';
import { useWorkspace } from '../features/inventory/details.tsx';
import { reference } from '../features/inventory/inventory.ts';
import { Heading } from '../layout/shell.tsx';

export function Dependencies() {
  const { model, inspect } = useWorkspace();
  return (
    <>
      <Heading title="依赖关系" subtitle="箭头从使用方指向提供方，仅展示声明中显式绑定的实例。" />
      <section className="panel divide-y">
        {model.dependencies.map(({ consumer, provider, role }) => (
          <div
            className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 p-3 text-sm sm:gap-6 sm:p-5"
            key={`${reference(consumer)}:${role}`}
          >
            {[consumer, model.byReference.get(provider)!].map((item, index) => (
              <button
                key={reference(item)}
                className={`h-full rounded-lg border p-3 text-left transition-colors hover:border-accent/60 active:bg-muted ${index ? 'col-start-3' : ''}`}
                onClick={() => inspect(item)}
              >
                <span className="font-medium">
                  {item.name}
                  <span className="mt-1 block text-xs font-normal text-secondary">
                    {item.target}
                  </span>
                </span>
              </button>
            ))}
            <div className="col-start-2 row-start-1 flex flex-col items-center text-xs text-accent">
              {role}
              <ArrowRight className="size-5" />
            </div>
          </div>
        ))}
        {!model.dependencies.length && (
          <p className="p-12 text-center text-sm text-secondary">当前声明没有实例依赖</p>
        )}
      </section>
    </>
  );
}
