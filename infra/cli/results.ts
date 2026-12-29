import type { Command, Row } from '@infrahub/infra';
function label(row: Row) {
  const stage = row.service ? `${row.service}@${row.host} ${row.operation}` : row.operation;
  const { retainedPath } = row;
  return retainedPath ? `${stage} (retained directory: ${retainedPath})` : stage;
}
function success(command: Command['kind'], rows: Row[]): string {
  switch (command) {
    case 'check': {
      const missing = rows
        .flatMap((row) => row.result?.pending ?? [])
        .map((item) => item.trim())
        .filter(Boolean);
      return missing.length
        ? `Preflight passed. Run bootstrap: ${missing.join(', ')}.`
        : 'Preflight passed. Host prerequisites are ready.';
    }
    case 'bootstrap':
      return rows.some((row) => row.result?.changed)
        ? 'Host ready. Changes applied.'
        : 'Host ready. No changes needed.';
    case 'deploy':
      return 'Deployment complete.';
    case 'backup-pull':
      return 'Download verified.';
    case 'backup':
      return 'Backup complete.';
    case 'restore':
      return 'Restore complete.';
  }
}

export function printResults(command: Command['kind'], rows: Row[]) {
  const byHost = Map.groupBy(rows, (row) => row.host);
  const completed = [...byHost.values()].filter((stages) =>
    stages.every((row) => row.status === 'ok'),
  ).length;
  const counts = `${completed}/${byHost.size} hosts completed`;
  console.log(`\n━━ ${command.toUpperCase()} SUMMARY ━━  ${counts}`);
  for (const [host, stages] of byHost) {
    if (stages.every((row) => row.status === 'ok')) {
      const summary = stages.every((row) => row.operation === 'dependency-check')
        ? 'External dependency ready.'
        : success(command, stages);
      console.log(`  ✓ ${host}  ${summary}`);
      for (const row of stages) if (row.service) console.log(`      OK       ${label(row)}`);
      continue;
    }
    const failed = stages.some((row) => row.status === 'failed');
    console.log(`  ${failed ? '✗' : '–'} ${host}  ${failed ? 'Failed' : 'Incomplete'}`);
    const labels = { ok: 'OK', failed: 'FAILED', 'not-run': 'NOT RUN' };
    for (const row of stages) console.log(`      ${labels[row.status].padEnd(8)} ${label(row)}`);
  }
}
