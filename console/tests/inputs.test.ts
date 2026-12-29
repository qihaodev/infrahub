import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { snapshot, watchInputs } from '../src/server/inputs.ts';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'console-inputs-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'inventory.yml');
  writeFileSync(config, 'one');
  return { config, ssh: join(dir, 'ssh_config') };
}

it('即时识别等长声明改写，声明缺失时拒绝生成指纹', () => {
  const { config } = setup();
  const original = snapshot(config);
  expect(snapshot(config)).toBe(original);
  writeFileSync(config, 'two');
  expect(snapshot(config)).not.toBe(original);
  rmSync(config);
  expect(() => snapshot(config)).toThrow();
});

it('相邻 SSH 配置的新建、等长替换和删除均改变指纹', () => {
  const { config, ssh } = setup();
  const absent = snapshot(config);
  writeFileSync(ssh, 'one');
  const present = snapshot(config);
  expect(present).not.toBe(absent);
  writeFileSync(`${ssh}.tmp`, 'two');
  renameSync(`${ssh}.tmp`, ssh);
  expect(snapshot(config)).not.toBe(present);
  rmSync(ssh);
  expect(snapshot(config)).toBe(absent);
});

it('SSH 配置的坏链接和目录不能回退为默认配置', () => {
  const { config, ssh } = setup();
  const target = `${ssh}.target`;
  symlinkSync(target, ssh);
  expect(() => snapshot(config)).toThrow();
  mkdirSync(target);
  expect(() => snapshot(config)).toThrow();
});

it('持续报告新建、链接目标改写、原子替换、删除及恢复，取消时不影响其他订阅', async () => {
  const { config, ssh } = setup();
  const target = `${ssh}.target`;
  const changed = vi.fn();
  onTestFinished(watchInputs(config, changed));

  async function expectChange(update: () => void) {
    changed.mockClear();
    update();
    await expect.poll(() => changed).toHaveBeenCalled();
  }

  await writeFile(target, 'one');
  await expectChange(() => symlinkSync(target, ssh));
  const linked = snapshot(config);
  await expectChange(() => writeFileSync(target, 'updated'));
  expect(snapshot(config)).not.toBe(linked);
  writeFileSync(`${config}.tmp`, 'two');
  await expectChange(() => renameSync(`${config}.tmp`, config));
  await expectChange(() => rmSync(config));
  await expectChange(() => writeFileSync(config, 'restored'));

  const detached = vi.fn();
  const unsubscribe = watchInputs(config, detached);
  unsubscribe();
  await expectChange(() => rmSync(ssh));
  expect(detached).not.toHaveBeenCalled();
});
