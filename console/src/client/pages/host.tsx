import { Link, useParams } from '@tanstack/react-router';
import { useWorkspace } from '../features/inventory/details.tsx';
import { Instances } from '../features/inventory/instances.tsx';
import { Heading } from '../layout/shell.tsx';

export function Host() {
  const { target } = useParams({ from: '/hosts/$target' });
  const { model } = useWorkspace();
  if (!model.hosts.includes(target))
    return (
      <Link to="/" className="text-accent">
        当前声明中没有此主机，返回概览
      </Link>
    );
  const instances = model.instances.filter((instance) => instance.target === target);
  const dependencies = model.dependencies.filter(({ consumer }) => consumer.target === target);
  return (
    <>
      <Heading
        title={target}
        subtitle={`当前声明：${instances.length} 个实例 · ${dependencies.length} 条依赖`}
      />
      <Instances key={target} target={target} />
    </>
  );
}
