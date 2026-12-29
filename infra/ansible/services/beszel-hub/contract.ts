import { Type } from 'typebox';
import { defineService } from '../../../src/services/contract.ts';

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isOwnerEmail(value: string) {
  const [local, domain, extra] = value.split('@');
  if (!local || !domain || extra !== undefined || value.length > 254 || local.length > 64)
    return false;
  const labels = domain.toLowerCase().split('.');
  return (
    /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*$/i.test(local) &&
    labels.length > 1 &&
    labels.every((part) => label.test(part)) &&
    /^[a-z]{2,}$/.test(labels.at(-1) ?? '')
  );
}

function isOrigin(value: string, field: 'app_url' | 'hub_url') {
  const url = URL.parse(value);
  if (!url || url.origin !== value || url.port === '0') return false;
  const { hostname } = url;
  if (hostname === 'hub.infrahub.internal') return false;
  if (field === 'app_url' && url.protocol === 'http:') {
    return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d+){3}$/.test(hostname);
  }
  return (
    url.protocol === 'https:' &&
    (hostname.startsWith('[') ||
      (hostname.length <= 253 && hostname.split('.').every((part) => label.test(part))))
  );
}

export const beszelHub = defineService({
  description:
    '汇总并展示 Beszel Agent 上报的监控数据。首次部署自动创建管理员和独立的自动化账户，默认启用 Agent 专用 TLS 网关。',
  config: {
    owner_email: Type.String({
      title: '管理员邮箱',
      description:
        '首次创建 Beszel 管理员和 PocketBase 超级用户时共用的邮箱。后续部署和恢复须保持一致，不能使用保留地址 infrahub@mock.test。',
    }),
    app_url: Type.Optional(
      Type.String({
        title: '面板访问地址',
        description:
          '用于生成浏览器链接，不改变监听地址。默认为 http://127.0.0.1:<app_port>。填写不带路径或尾斜杠的 HTTPS 地址，仅回环地址允许 HTTP。',
      }),
    ),
    app_port: Type.Integer({
      title: '面板端口',
      minimum: 1,
      maximum: 65535,
      default: 8090,
      description: 'Hub Web 界面和 API 的 HTTP 端口，仅绑定宿主机 127.0.0.1，可通过 SSH 隧道访问。',
    }),
    hub_url: Type.Optional(
      Type.String({
        title: 'Agent 连接地址',
        description:
          'Agent 连接 Hub 的外部 HTTPS 地址，须可达且证书受信任，不带路径或尾斜杠。指定后停用内置网关，不能同时设置 agent_port。',
      }),
    ),
    agent_port: Type.Optional(
      Type.Integer({
        title: 'Agent 网关端口',
        minimum: 1,
        maximum: 65535,
        description:
          '未设置 hub_url 时自动部署 .tls-proxy，由 Caddy 签发和续签证书。默认监听 TCP 8091，仅开放 Agent 连接路径。跨机时只需向 Agent 放行此端口。',
      }),
    ),
  },
  ports: ['app_port', 'agent_port'],
  management: { port: 'app_port', path: '/' },
  validate(_name, config) {
    if (!isOwnerEmail(config.owner_email))
      return [{ path: ['owner_email'], message: 'Invalid owner email address' }];
    if (config.owner_email.toLowerCase() === 'infrahub@mock.test')
      return [{ path: ['owner_email'], message: 'This email is reserved for InfraHub automation' }];
    for (const field of ['app_url', 'hub_url'] as const) {
      const value = config[field];
      if (value !== undefined && !isOrigin(value, field))
        return [
          {
            path: [field],
            message: `${field} must be a canonical HTTPS origin without a trailing slash${field === 'app_url' ? ' (HTTP allowed on loopback)' : ''}; the internal Hub hostname is reserved`,
          },
        ];
    }
    // A schema default would reserve the gateway port even when Agents use an external origin.
    if (config.hub_url === undefined) config.agent_port ??= 8091;
    else if (config.agent_port !== undefined)
      return [{ path: ['agent_port'], message: 'agent_port cannot be set with hub_url' }];
    return [];
  },
});
