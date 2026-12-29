import { expect, it } from 'vitest';
import { WorkspaceEditError } from '../src/config/workspace-files.ts';
import { changeHost, inspectHost } from '../src/config/ssh-hosts.ts';

const connection = {
  hostname: 'node.example',
  port: 2222,
  user: 'ops',
  identityFile: '~/.ssh/node',
};

it('新建独立块，再移除时不留下指令', () => {
  const created = changeHost('', 'node', connection);
  expect(inspectHost(created, 'node')).toEqual({ mode: 'local', connection });
  expect(changeHost(created, 'node', undefined)).toBe('');
});

it('共享规则不作为本地连接，新块在全局指令之后、通配默认值之前生效', () => {
  const global = '# defaults\r\nServerAliveInterval 60\r\n';
  const defaults = 'Host *\r\n  User fallback\r\nHost other\r\n  ProxyJump gateway';
  const text = global + defaults;
  expect(inspectHost(text, 'node')).toEqual({ mode: 'external' });
  expect(changeHost(text, 'node', undefined)).toBe(text);
  const created = changeHost(text, 'node', { hostname: 'example', user: 'ops' });
  expect(created).toBe(global + 'Host node\r\n  HostName example\r\n  User ops\r\n' + defaults);
  expect(changeHost(created, 'node', undefined)).toBe(text);
});

it('原位更新大小写混合的指令，保留等号、缩进、注释、空行及无末尾换行的相邻块', () => {
  const header = '# hosts\nHost other\n  ForwardAgent yes\n\nhOsT node # label\n';
  const tail = '\n# next\nHost last\n  HostName unchanged';
  const text = header + '\thostNAME = old # dns\n  # login\n  USER ops # note\n' + tail;
  const edited = changeHost(text, 'node', { hostname: 'new' });
  expect(edited).toBe(header + '\thostNAME = new # dns\n  # login\n  # note\n' + tail);
  const expanded = changeHost(edited, 'node', connection);
  expect(inspectHost(expanded, 'node')).toEqual({ mode: 'local', connection });
  expect(changeHost(expanded, 'node', undefined)).toBe(
    '# hosts\nHost other\n  ForwardAgent yes\n\n# label\n\t# dns\n  # login\n  # note\n' + tail,
  );
});

it('没有独立块时可保留外部配置，但不在未知的全局作用域中写入', () => {
  const text = 'Include conf.d/*\nMatch exec "sensitive"\n  User ops\n';
  expect(changeHost(text, 'node', undefined)).toBe(text);
  expect(() => changeHost(text, 'node', connection)).toThrow(WorkspaceEditError);
});

const simple = 'Host node\n  HostName old\n';

it.each([
  'ProxyJump node\n' + simple,
  simple + 'Host other\n  pRoXyJuMp "gateway,ops@NODE:2222"\n',
  simple + 'Host *\n  ProxyJump %h\n',
])('跳板引用目标或无法安全判断时拒绝删除独立块 %#', (text) => {
  expect(() => changeHost(text, 'node', undefined)).toThrow(WorkspaceEditError);
});

it('跳板引用不妨碍添加或更新主机，用户名和主机名前缀不算引用', () => {
  const other = 'Host other\n  ProxyJump node@node-alt:2222\n';
  expect(changeHost(simple + other, 'node', undefined)).toBe(other);

  const dependent = 'Host other\n  ProxyJump node\n';
  const created = changeHost(dependent, 'node', { hostname: 'old' });
  expect(created).toBe(simple + dependent);
  expect(changeHost(created, 'node', { hostname: 'new' })).toBe(
    'Host node\n  HostName new\n' + dependent,
  );
});

it.each([
  simple + '  ProxyCommand sensitive\n',
  simple + '  HOSTNAME sensitive\n',
  simple + '  IdentityFile /one\n  IdentityFile /two\n',
  simple + simple,
  'Host node other\n  HostName old\n',
  'Host other node\n  HostName old\n' + simple,
  'Host "node"\n  HostName old\n',
  'Host node\n  User ops\n',
  simple + '  User "sensitive"\n',
  simple + '  Port 65536\n',
  simple + '  IdentityFile ~/.ssh/%h\n',
  'Host *\n  User fallback\n' + simple,
  'Include conf.d/*\n' + simple,
  simple + 'Match exec "sensitive"\n  User ops\n',
  simple + 'Host other\n  User trailing  \n',
  simple + 'Host other\n  User "sensitive\n',
])('不确定能否无损修改时拒绝编辑和删除，且不回传原始内容 %#', (text) => {
  expect(inspectHost(text, 'node')).toEqual({ mode: 'readonly' });
  for (const change of [connection, undefined]) {
    expect(() => changeHost(text, 'node', change)).toThrow(
      new WorkspaceEditError('无法安全修改 SSH 配置，请手动编辑配置文件。'),
    );
  }
});
