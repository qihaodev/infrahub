import { Instances } from '../features/inventory/instances.tsx';
import { Heading } from '../layout/shell.tsx';

export function InstancesPage() {
  return (
    <>
      <Heading
        title="服务实例管理"
        subtitle="将逻辑服务绑定到主机。点击实例可查看依赖或部署，解除绑定不会清理远端服务。"
      />
      <Instances />
    </>
  );
}
