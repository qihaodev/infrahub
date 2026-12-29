import { Type } from 'typebox';
import { defineService } from '../../../src/services/contract.ts';

export const panel = defineService({
  description: 'PasarGuard 管理面板。首次部署自动创建管理员，并为节点注册和管理签发专用 API 密钥。',
  config: {
    panel_port: Type.Integer({
      title: '面板端口',
      description: '面板和 API 的 HTTP 端口，仅监听主机 127.0.0.1，可通过 SSH 隧道访问。',
      minimum: 1,
      maximum: 65535,
      default: 8000,
    }),
    owner_username: Type.String({
      title: '管理员用户名',
      description:
        '初始管理员用户名，限 3～32 位英文字母、数字或下划线，不能使用 infrahub（不区分大小写）。初始密码自动生成，保存在服务目录的 owner.json 中。',
      pattern: '^[a-zA-Z0-9_]{3,32}$',
      default: 'owner',
    }),
  },
  validate(_name, config) {
    return config.owner_username.toLowerCase() === 'infrahub'
      ? [
          {
            path: ['owner_username'],
            message: 'owner_username infrahub is reserved for automation',
          },
        ]
      : [];
  },
  ports: ['panel_port'],
  management: { port: 'panel_port', path: '/' },
});
