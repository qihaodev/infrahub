import {
  LineType,
  parse,
  stringify,
  type Directive,
  type Line,
  type Section,
  type SSHConfig,
} from 'ssh-config';
import { WorkspaceEditError } from './workspace-files.ts';
import { validConnection, type HostConnection, type ManagedHost } from './host-types.ts';

const fields = {
  HostName: 'hostname',
  Port: 'port',
  User: 'user',
  IdentityFile: 'identityFile',
} as const;
const keys = new Map(
  Object.entries(fields).map(([name, key]) => [name.toLowerCase(), key] as const),
);

function unsafe(): never {
  throw new WorkspaceEditError('无法安全修改 SSH 配置，请手动编辑配置文件。');
}

export function inspectHost(text: string, alias: string): Pick<ManagedHost, 'mode' | 'connection'> {
  try {
    const config = parseConfig(text);
    const host = findHost(config, alias);
    if (!host) return { mode: 'external' };
    assertSafeContext(config, host);
    return { mode: 'local', connection: readConnection(host) };
  } catch (error) {
    if (error instanceof WorkspaceEditError) return { mode: 'readonly' };
    throw error;
  }
}

export function changeHost(
  text: string,
  alias: string,
  connection: HostConnection | undefined,
): string {
  const config = parseConfig(text);
  const host = findHost(config, alias);
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  if (!host) {
    if (!connection) return text;
    assertSafeContext(config, host);
    // OpenSSH 优先采用首次赋值。新块放在通配规则之前，但不能把全局指令纳入新块。
    const first = config.findIndex((line) => 'config' in line);
    const block = `Host ${alias}${newline}${directives(connection, newline)}`;
    if (first === -1) return text + (text && !text.endsWith('\n') ? newline : '') + block;
    config.splice(first, 0, ...parseConfig(block));
    return stringify(config);
  }

  assertSafeContext(config, host, connection ? undefined : alias);
  readConnection(host);
  const remaining = { ...connection };
  for (const [index, line] of host.config.entries()) {
    if (line.type !== LineType.DIRECTIVE) continue;
    const key = keys.get(line.param.toLowerCase())!;
    if (remaining[key] === undefined) host.config[index] = withoutDirective(line);
    else line.value = String(remaining[key]);
    delete remaining[key];
  }
  if (connection) {
    host.config.unshift(...parseConfig(directives(remaining, newline)));
  } else {
    const comments = withoutDirective(host);
    comments.after += stringify(host.config);
    config[config.indexOf(host)] = comments;
  }
  return stringify(config);
}

function parseConfig(text: string): SSHConfig {
  try {
    const config = parse(text);
    if (text.includes('\0') || /\r(?!\n)/.test(text) || stringify(config) !== text) unsafe();
    return config;
  } catch {
    // 解析器的异常可能包含原始指令或命令。
    unsafe();
  }
}

function findHost(config: SSHConfig, alias: string): Section | undefined {
  let host: Section | undefined;
  for (const line of config) {
    if (!('config' in line) || line.param.toLowerCase() !== 'host') continue;
    const patterns = hostPatterns(line);
    if (patterns.some((pattern) => /['"\\#]/.test(pattern))) unsafe();
    if (!patterns.some((pattern) => pattern.toLowerCase() === alias.toLowerCase())) continue;
    if (host || line.quoted || line.value !== alias) unsafe();
    host = line;
  }
  return host;
}

function assertSafeContext(
  config: SSHConfig,
  host: Section | undefined,
  removingAlias?: string,
): void {
  // 不展开外部文件，也不求值条件或推断二次匹配的结果。
  let beforeHost = true;
  for (const line of config) {
    if (line.type !== LineType.DIRECTIVE) continue;
    if (line === host) beforeHost = false;
    const section = 'config' in line;
    if (line.param.toLowerCase() === 'match') unsafe();
    const wildcard = section && hostPatterns(line).some((pattern) => /[*?]/.test(pattern));
    for (const entry of section ? line.config : [line]) {
      if (entry.type !== LineType.DIRECTIVE) continue;
      const key = entry.param.toLowerCase();
      if (key === 'include' || key === 'canonicalizehostname') unsafe();
      if (key === 'proxyjump' && removingAlias) assertUnreferencedJump(entry, removingAlias);
      if (keys.has(key) && (!section || (host && beforeHost && wildcard))) unsafe();
    }
  }
}

function assertUnreferencedJump(line: Directive, alias: string): void {
  if (typeof line.value !== 'string' || line.after.startsWith('#')) unsafe();
  const value = line.value.replace(/^(['"])(.*)\1$/, '$2').toLowerCase();
  if (value === 'none') return;

  // 只接受能直接分辨主机名的静态跳板，不猜测转义或动态展开的结果。
  for (const jump of value.split(',')) {
    const match = /^(?:ssh:\/\/)?(?:[\w.+-]+@)?(?:([\w.-]+)|\[([\w.:-]+)\])(?::\d+)?$/.exec(jump);
    if (!match || (match[1] ?? match[2]) === alias.toLowerCase()) unsafe();
  }
}

function hostPatterns(line: Section): string[] {
  return typeof line.value === 'string' ? [line.value] : line.value.map(({ val }) => val);
}

function readConnection(host: Section): HostConnection {
  const connection: Partial<HostConnection> = {};
  for (const line of host.config) {
    if (line.type !== LineType.DIRECTIVE) continue;
    const key = keys.get(line.param.toLowerCase());
    if (!key || key in connection || line.quoted || typeof line.value !== 'string') unsafe();
    if (line.after.startsWith('#')) unsafe();
    if (key === 'port') {
      if (!/^[1-9]\d*$/.test(line.value)) unsafe();
      connection.port = Number(line.value);
    } else connection[key] = line.value;
  }
  if (!validConnection(connection)) unsafe();
  return connection;
}

function directives(connection: Partial<HostConnection>, newline: string): string {
  let text = '';
  for (const [name, key] of Object.entries(fields)) {
    if (connection[key] !== undefined) text += `  ${name} ${connection[key]}${newline}`;
  }
  return text;
}

// ssh-config 将缩进、行尾注释和相邻空行附着在指令上，删除时只去掉指令本身。
function withoutDirective({ before, after }: Directive): Line {
  if (after.includes('#')) {
    return { type: LineType.COMMENT, before, content: after.trimStart(), after: '' };
  }
  return {
    type: LineType.EMPTY,
    before: before.replace(/[ \t]+$/, ''),
    after: after.replace(/^\r?\n/, ''),
  };
}
