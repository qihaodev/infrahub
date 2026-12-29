import { expect, it } from 'vitest';
import { parseRequest } from '../cli/request.ts';

it.each(['restore', 'backup', 'backup-pull'])('%s requires named instance options', (command) => {
  expect(() => parseRequest([command, 'xray', '-t', 'vm'])).toThrow(/--service/);
  expect(() => parseRequest([command, '-t', 'vm'])).toThrow(/--service/);
  expect(() => parseRequest([command, '-s', 'xray'])).toThrow(`${command} requires -t/--target`);
  expect(parseRequest([command, '--service', 'xray', '--target', 'vm'])).toMatchObject({
    command: { instance: { service: 'xray', target: 'vm' } },
  });
});

it.each(['--with-sudo-password', '-K'])('%s 请求 sudo 密码', (flag) => {
  expect(parseRequest(['bootstrap', flag])).toMatchObject({ askBecomePass: true });
});

it.each([
  { args: ['frobnicate'], error: 'Unknown command: frobnicate' },
  { args: ['bootstrap', '-s', 'demo'], error: 'bootstrap does not accept --service' },
  { args: ['bootstrap', '-t', 'vps 3; rm -rf /'], error: 'Invalid SSH alias' },
  { args: ['bootstrap', '-t', 'localhost'], error: 'Invalid SSH alias' },
  { args: ['backup-pull', '-s', 'app', '-t', '127.0.0.1'], error: 'Invalid SSH alias' },
  { args: ['deploy', '--replace'], error: 'only valid for restore' },
  {
    args: ['backup', '-s', 'demo', '-t', 'vps1', '--snapshot', 'abc'],
    error: '--snapshot and --file are only valid for restore',
  },
  {
    args: ['restore', '-s', 'demo', '-t', 'vps1', '--file', 'backup.tar.gz', '--snapshot', 'abc'],
    error: 'only one may be selected',
  },
])('解析时拒绝：$error', ({ args, error }) => {
  expect(() => parseRequest(args)).toThrow(error);
});
