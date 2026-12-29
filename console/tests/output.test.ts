import { expect, it } from 'vitest';
import { filterOutput } from '../src/server/output.ts';

it('redacts raw and JSON-escaped passwords across independent output streams', () => {
  const password = 'a"b\\c';
  const json = JSON.stringify(password);
  const chunks: string[] = [];
  const log = filterOutput((text) => chunks.push(text), password);

  expect(log.redact(`${password} ${json}`)).toBe('[已隐藏] "[已隐藏]"');
  log.write(`out: ${json.slice(0, 3)}`, 'stdout');
  log.write('warning\na"', 'stderr');
  expect(chunks.join('')).toBe('out: "warning\n');
  log.write(json.slice(3), 'stdout');
  log.write('b\\c done\n', 'stderr');
  log.flush();
  expect(chunks.join('')).toBe('out: "warning\n[已隐藏]"[已隐藏] done\n');
});

it('waits for a possible JSON escape and flushes ordinary prefixes only once', () => {
  const chunks: string[] = [];
  const log = filterOutput((text) => chunks.push(text), 'end\\');

  log.write('end\\', 'stdout');
  log.write('\\ end\\', 'stdout');
  log.write('en', 'stderr');
  log.flush();
  log.flush();
  expect(chunks.join('')).toBe('[已隐藏] [已隐藏]en');
});
