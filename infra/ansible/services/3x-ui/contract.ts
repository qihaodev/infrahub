import { Type } from 'typebox';
import { defineService } from '../../../src/services/contract.ts';

function port(title: string, value: number, description: string) {
  return Type.Integer({ title, description, minimum: 1, maximum: 65535, default: value });
}

export const threeXUI = defineService({
  description:
    '在同一容器中部署 3x-ui 管理面板和 Xray，自动检查面板可用性，代理入站需在面板中创建。',
  config: {
    panel_port: port(
      '面板端口',
      2053,
      '面板 HTTP 端口，仅在主机 127.0.0.1 上发布，映射到容器 TCP 2053。须与代理端口不同。',
    ),
    proxy_port: port(
      '代理端口',
      443,
      '对外发布的 TCP 代理端口，须与面板端口不同。固定映射到容器 TCP 443，入站须监听该端口。',
    ),
  },
  ports: ['panel_port', 'proxy_port'],
  management: { port: 'panel_port', path: '/' },
  validate(_name, config) {
    return config.panel_port === config.proxy_port
      ? [{ path: ['proxy_port'], message: 'panel_port and proxy_port must be different' }]
      : [];
  },
});
