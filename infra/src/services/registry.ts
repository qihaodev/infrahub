import { threeXUI } from '../../ansible/services/3x-ui/contract.ts';
import { beszelHub } from '../../ansible/services/beszel-hub/contract.ts';
import { beszelAgent } from '../../ansible/services/beszel-agent/contract.ts';
import { caddy } from '../../ansible/services/caddy/contract.ts';
import { cliProxyApi } from '../../ansible/services/cliproxyapi/contract.ts';
import { frps } from '../../ansible/services/frps/contract.ts';
import { frpc } from '../../ansible/services/frpc/contract.ts';
import type { ServiceDefinition } from './contract.ts';
import { panel } from '../../ansible/services/pasarguard-panel/contract.ts';
import { node } from '../../ansible/services/pasarguard-node/contract.ts';

export const contracts = new Map([
  ['3x-ui', threeXUI],
  ['beszel-hub', beszelHub],
  ['beszel-agent', beszelAgent],
  ['caddy', caddy],
  ['cliproxyapi', cliProxyApi],
  ['pasarguard-panel', panel],
  ['pasarguard-node', node],
  ['frps', frps],
  ['frpc', frpc],
]);

export function getServices(): readonly ServiceDefinition[] {
  return Array.from(contracts, ([use, contract]) => {
    const { description, config, dependencies, ports, management } = contract;
    return structuredClone({ use, description, config, dependencies, ports, management });
  });
}
