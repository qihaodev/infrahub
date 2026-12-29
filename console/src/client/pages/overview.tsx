import { Link } from '@tanstack/react-router';
import { ChevronRight } from 'lucide-react';
import server from '../assets/server.svg';
import { useWorkspace } from '../features/inventory/details.tsx';
import { Instances } from '../features/inventory/instances.tsx';
import { Heading } from '../layout/shell.tsx';

export function Overview() {
  const { model } = useWorkspace();
  return (
    <>
      <Heading
        title="基础设施概览"
        subtitle={`当前声明：${model.hosts.length} 台主机 · ${model.services.length} 个逻辑服务 · ${model.instances.length} 个实例 · ${model.dependencies.length} 条依赖`}
      />
      <div className="host-grid mb-7 grid gap-4 empty:hidden">
        {model.hosts.map((target, index) => {
          const instances = model.instances.filter((item) => item.target === target);
          const count = model.dependencies.filter(
            ({ consumer }) => consumer.target === target,
          ).length;
          return (
            <Link
              key={target}
              to="/hosts/$target"
              params={{ target }}
              className="panel host-card group relative isolate flex min-h-36 items-center overflow-hidden p-6 shadow-none transition-colors hover:border-accent/60 active:bg-muted"
            >
              <img
                className="absolute right-0 -z-10 h-full w-[48%] object-contain object-center"
                src={server}
                alt=""
                style={{ filter: `hue-rotate(${(index % 4) * 50}deg)` }}
              />
              <div className="w-[57%]">
                <div className="mb-2 text-xs font-medium text-secondary">SSH 主机</div>
                <h2 className="flex items-center gap-1.5 text-lg font-semibold tracking-tight transition-colors group-hover:text-accent">
                  {target}
                  <ChevronRight className="size-4 shrink-0 text-secondary group-hover:text-accent" />
                </h2>
                <p className="mt-3 text-[13px] text-secondary">
                  {instances.length} 个实例 · {count} 条依赖
                </p>
              </div>
            </Link>
          );
        })}
      </div>
      <Instances />
    </>
  );
}
