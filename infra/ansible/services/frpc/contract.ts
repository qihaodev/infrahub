import { BlockList, isIP } from 'node:net';
import { Type } from 'typebox';
import type { ValidationIssue } from '../../../src/config/issues.ts';
import { defineService } from '../../../src/services/contract.ts';

// BlockList also matches IPv4 rules against IPv4-mapped IPv6 addresses.
const listenerAddresses = new BlockList();
listenerAddresses.addAddress('127.0.0.1');
listenerAddresses.addAddress('0.0.0.0');

function reachesIPv4Loopback(address: string) {
  return listenerAddresses.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

const proxySchema = Type.Object(
  {
    name: Type.String({
      title: '规则名称',
      description:
        '规则名在本列表内须唯一，建议与被转发的逻辑服务同名。以英文字母或数字开头，其余字符还可用点、下划线和连字符。注册时自动添加实例前缀。',
      pattern: '^[A-Za-z0-9][A-Za-z0-9._-]*$',
    }),
    local_ip: Type.String({
      title: '目标 IP 地址',
      description: 'frpc 主机可达的目标 IP 地址，不支持域名或 IPv6 区域标识。默认指向 frpc 本机。',
      default: '127.0.0.1',
    }),
    local_port: Type.Integer({
      title: '目标端口',
      description: '目标服务在 local_ip 上监听的 TCP 端口，不得转发同机任何 frpc 实例的管理 API。',
      minimum: 1,
      maximum: 65535,
    }),
    remote_port: Type.Integer({
      title: '服务端映射端口',
      description: 'frps 仅在 127.0.0.1 上监听此 TCP 映射端口，端口须在该服务端的 allow_ports 内。',
      minimum: 1024,
      maximum: 65535,
    }),
  },
  {
    title: '转发规则',
    description: '将 frps 的回环端口 remote_port 转发到 frpc 可达的 local_ip:local_port。',
    additionalProperties: false,
  },
);

export const frpc = defineService({
  description:
    'FRP 客户端，通过 server 指定要连接的 frps 实例。部署时自动获取客户端证书并核验 TCP 转发规则的注册状态。两端证书有效期为 365 天，请在各自到期前的最后 30 天内重新部署双方，先 frps 后 frpc。',
  config: {
    admin_port: Type.Integer({
      title: '管理端口',
      description:
        'frpc 的 HTTPS 管理端口，仅监听 127.0.0.1，用于健康检查和核验转发规则，不可转发。',
      minimum: 1024,
      maximum: 65535,
      default: 7400,
    }),
    proxies: Type.Array(proxySchema, {
      title: 'TCP 转发规则',
      description: '从 frps 回环地址转发到目标服务的 TCP 规则，至少配置一条。',
      minItems: 1,
    }),
  },
  ports: ['admin_port'],
  dependencies: { server: 'frps' },
  validatePeers(config, peers) {
    const ports = new Set(peers.map((peer) => peer.admin_port));
    return config.proxies.flatMap((proxy, index) =>
      ports.has(proxy.local_port) && reachesIPv4Loopback(proxy.local_ip)
        ? [
            {
              path: ['proxies', String(index), 'local_port'],
              message: `proxies.${index}.local_port must not forward another frpc admin API`,
            },
          ]
        : [],
    );
  },
  validate(_name, config) {
    const names = new Set<string>();
    const issues: ValidationIssue[] = [];
    for (const [index, proxy] of config.proxies.entries()) {
      const path = ['proxies', String(index)];
      if (!isIP(proxy.local_ip) || proxy.local_ip.includes('%'))
        issues.push({
          path: [...path, 'local_ip'],
          message: `proxies.${index}.local_ip must be an IP address`,
        });
      else if (proxy.local_port === config.admin_port && reachesIPv4Loopback(proxy.local_ip))
        issues.push({
          path: [...path, 'local_port'],
          message: `proxies.${index}.local_port must not forward the frpc admin API`,
        });
      if (names.has(proxy.name))
        issues.push({ path: [...path, 'name'], message: `proxies.${index}.name must be unique` });
      names.add(proxy.name);
    }
    return issues;
  },
});
