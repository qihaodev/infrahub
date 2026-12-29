import { Type } from 'typebox';
import { defineService } from '../../../src/services/contract.ts';

export const cliProxyApi = defineService({
  description:
    '为客户端代理模型 API 请求。首次部署自动生成管理密钥和客户端 API 密钥。上游授权及后续业务配置由管理后台维护，重复部署不重置。',
  config: {
    app_port: Type.Integer({
      title: 'API 与管理后台端口',
      minimum: 1,
      maximum: 65535,
      default: 8317,
      description:
        '客户端 API 与管理后台共用的 HTTP 端口，仅绑定宿主机 127.0.0.1。对外反代时只转发客户端 API，避免暴露管理端点。',
    }),
  },
  ports: ['app_port'],
  management: { port: 'app_port', path: '/management.html' },
});
