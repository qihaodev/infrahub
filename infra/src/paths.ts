import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 部署清单和 playbook 均以包根目录为基准，不依赖操作者的工作目录。 */
export const INFRA_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_CONFIG = join(INFRA_ROOT, 'infra.yml');
export const ANSIBLE_ROOT = join(INFRA_ROOT, 'ansible');

export function backupDirectory(service: string, target: string) {
  return join(INFRA_ROOT, '.backups', service, target);
}
