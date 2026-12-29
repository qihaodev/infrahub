import { isIP } from 'node:net';
import { Type } from 'typebox';
import { defineService } from '../../../src/services/contract.ts';
import type { ValidationIssue } from '../../../src/config/issues.ts';

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function validAddress(address: string) {
  if (isIP(address)) return !address.includes('%');
  const hostname = address.replace(/\.$/, '');
  return (
    hostname.length <= 253 &&
    !/^[\d.]+$/.test(hostname) &&
    hostname.split('.').every((part) => label.test(part))
  );
}

export const frps = defineService({
  description:
    'FRP 服务端，自动为绑定的 frpc 签发证书并强制双向 TLS 认证。TCP 映射端口仅监听本机回环地址。两端证书有效期为 365 天，请在各自到期前的最后 30 天内重新部署双方，先 frps 后 frpc。',
  config: {
    server_addr: Type.Optional(
      Type.String({
        title: '服务端地址',
        description:
          '供 frpc 连接的 IP 地址或域名，不含端口。省略时，同机使用 127.0.0.1，跨机自动获取 frps 主机默认路由的 IPv4 地址。',
      }),
    ),
    bind_port: Type.Integer({
      title: '服务端监听端口',
      description: 'frps 在 0.0.0.0 上接收 frpc 连接的 TCP 端口，建议仅向客户端主机放行。',
      minimum: 1024,
      maximum: 65535,
      default: 7000,
    }),
    allow_ports: Type.Array(
      Type.Union(
        [
          Type.Integer({
            title: '单个端口',
            description: '允许映射的单个 TCP 端口。',
            minimum: 1024,
            maximum: 65535,
          }),
          Type.String({
            title: '端口范围',
            description:
              '含两端的端口范围，如 18080-18089。起止端口须在 1024～65535 内，起始值不得大于结束值。',
            pattern: '^[1-9][0-9]{3,4}-[1-9][0-9]{3,4}$',
          }),
        ],
        { title: '端口或范围', description: '单个端口号或“起始端口-结束端口”字符串。' },
      ),
      {
        title: '允许映射的端口',
        description:
          '允许 frpc 在 frps 的 127.0.0.1 上映射的 TCP 端口，至少指定一个端口号或端口范围。',
        minItems: 1,
      },
    ),
  },
  ports: ['bind_port'],
  validate(_name, config) {
    const issues: ValidationIssue[] = [];
    if (config.server_addr !== undefined && !validAddress(config.server_addr))
      issues.push({
        path: ['server_addr'],
        message: 'server_addr must be an IP address or DNS name',
      });
    for (const [index, entry] of config.allow_ports.entries()) {
      if (typeof entry === 'number') continue;
      const [start, end] = entry.split('-').map(Number);
      if (start < 1024 || end > 65535 || start > end)
        issues.push({
          path: ['allow_ports', String(index)],
          message: `allow_ports.${index} must be an ordered range within 1024-65535`,
        });
    }
    return issues;
  },
});
