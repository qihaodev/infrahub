import { createInterface } from 'node:readline/promises';
import { listBackups, type Instance } from '@infrahub/infra';

// listBackups orders snapshots newest first; Enter confirms the first displayed option.
const LATEST_CHOICE = 1;

export function restoreChoice(answer: string, count: number): number | 'cancel' | 'invalid' {
  const input = answer.trim();
  if (input.toLowerCase() === 'q') return 'cancel';
  const index = Number(input || LATEST_CHOICE) - 1;
  return (!input || /^\d+$/.test(input)) && index >= 0 && index < count ? index : 'invalid';
}

export async function chooseRestoreFile(instance: Instance, replace: boolean) {
  const choices = await listBackups(instance);
  if (!choices.length)
    throw new Error(
      `No local backups for ${instance.service} on ${instance.target}. Use --file for another archive.`,
    );
  console.log(
    `Restore ${instance.service} on ${instance.target}${replace ? ' (replacement authorized: the existing instance will be stopped and preserved)' : ''}`,
  );
  choices.forEach((choice, i) =>
    console.log(
      `  ${i + 1}. ${choice.time}   ${choice.bytes.toLocaleString('en-US')} bytes${i + 1 === LATEST_CHOICE ? '   latest' : ''}`,
    ),
  );
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const prompt = `Enter a number [${LATEST_CHOICE}] to restore, or q to cancel: `;
  try {
    for (;;) {
      // Each invalid answer requires a new interactive choice.
      // eslint-disable-next-line no-await-in-loop
      const choice = restoreChoice(await terminal.question(prompt), choices.length);
      if (choice === 'cancel') return undefined;
      if (typeof choice === 'number') return choices[choice]!.path;
      console.error('Invalid backup number.');
    }
  } finally {
    terminal.close();
  }
}
