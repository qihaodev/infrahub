import { Type } from 'typebox';
import { defineService } from '../../../src/services/contract.ts';

export const node = defineService({
  description:
    'PasarGuard 代理节点。panel 绑定管理此节点的面板实例，部署时自动维护节点证书、向该面板注册并验证连接。',
  config: {
    service_port: Type.Integer({
      title: '节点管理端口',
      description:
        '供面板连接节点的 gRPC 管理端口。同机仅监听 127.0.0.1，跨机监听节点默认路由的 IPv4 地址，建议仅向面板放行 TCP。',
      minimum: 1,
      maximum: 65535,
      default: 62050,
    }),
    proxy_port: Type.Optional(
      Type.Integer({
        title: '代理端口',
        description:
          '对外发布的 TCP 和 UDP 代理端口，需先在面板中配置同端口入站。不能与 service_port 相同，也不能使用容器固定管理端口 62050。省略时不发布代理端口。',
        minimum: 1,
        maximum: 65535,
      }),
    ),
    core_config_id: Type.Integer({
      title: '核心配置 ID',
      description: '节点使用的核心配置 ID，须在绑定的面板中存在。部署时自动同步到节点注册记录。',
      minimum: 1,
      default: 1,
    }),
  },
  validate(_name, config) {
    return config.proxy_port === 62050
      ? [{ path: ['proxy_port'], message: 'proxy_port 62050 is reserved for Node management' }]
      : [];
  },
  ports: ['service_port', 'proxy_port'],
  dependencies: { panel: 'pasarguard-panel' },
});
