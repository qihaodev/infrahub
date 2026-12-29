import { defineService } from '../../../src/services/contract.ts';

export const beszelAgent = defineService({
  description:
    '采集主机和容器指标。自动注册并主动连接 hub 指定的 Beszel Hub，无需开放入站端口。直接挂载 Docker Socket，只读挂载不限制 Docker API 权限。',
  config: {},
  dependencies: { hub: 'beszel-hub' },
});
