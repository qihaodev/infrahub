import { Type } from 'typebox';
import { defineService } from '../../../src/services/contract.ts';

export const caddy = defineService({
  description:
    '使用主机网络运行 Caddy，提供 Web 站点和反向代理。部署时在隔离环境中校验配置，按需平滑重载。',
  config: {
    caddyfile: Type.String({
      title: 'Caddyfile 配置',
      contentMediaType: 'text/plain',
      description:
        '填写完整的 Caddyfile，至少声明一个 HTTP 站点，不得含 NUL。仅限本机访问时使用 bind 127.0.0.1。admin 和 storage 由 InfraHub 管理，请勿设置。',
    }),
  },
  validate(_name, { caddyfile }) {
    if (!caddyfile.trim() || caddyfile.includes('\0'))
      return [
        {
          path: ['caddyfile'],
          message: 'config.caddyfile must be a non-blank string without NUL',
        },
      ];
    return [];
  },
});
