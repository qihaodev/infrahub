import { pathToFileURL } from 'node:url';
import { run, ConfigError, WorkspaceEditError, type RunEvent } from '@infrahub/infra';
import { chooseRestoreFile } from './restore-menu.ts';
import { parseRequest, UsageError } from './request.ts';
import { printResults } from './results.ts';

function progress(event: RunEvent) {
  switch (event.type) {
    case 'planned':
      console.log(`targets: ${event.preview.targets.join(', ')}\n`);
      break;
    case 'interrupted':
      console.error('Execution interrupted. Results before interruption:');
      for (const row of event.rows)
        console.error(
          `  ${row.status}  ${row.operation}  ${row.service ? row.service + '@' : ''}${row.host}`,
        );
      break;
    case 'catalog':
      console.log(
        `Snapshots: ${event.total}; already verified: ${event.total - event.pending}; to download: ${event.pending}`,
      );
      break;
    case 'download':
      console.log(`Downloading ${event.bytes} bytes to ${event.directory}`);
      break;
    case 'verified':
      console.log(`Verified archive: ${event.path}`);
      break;
  }
}

const USAGE = `Usage: infra <command> [arguments] [options]

Commands
  check [--service <name>] [--target <alias>]
  └─ Check host prerequisites without making changes

  bootstrap [--target <alias>]
  └─ Prepare Python 3, Docker and Compose

  deploy [--service <name>] [--target <alias>]
  └─ Prepare hosts, deploy services and verify

  backup -s <service> --target <alias>
  └─ Create a backup on the target VPS

  backup-pull -s <service> -t <alias> [--snapshot <id> [--output <path>]]
  └─ Pull missing verified snapshots into infra/.backups/<service>/<alias>/

  restore -s <service> --target <alias> [--snapshot <id> | --file <path>] [--replace]
  └─ Choose a local backup interactively or specify a source; --replace permits downtime

Options
  -s, --service <name>       Filter by declared service
  -t, --target <alias>       Select an SSH host alias
      --config <path>        Select a deployment file and its optional sibling ssh_config
  -K, --with-sudo-password   Prompt for the remote sudo password (not the SSH password)
  -h, --help                 Show this help

By default, check and bootstrap include all declared hosts, even those without services.
Both deploy and check --service require matching instances. Empty selections are errors.
With bootstrap -t <alias>, the host need not be declared and no deployment file is required.
Service actions require a matching playbook.
Exit codes: 0 success, 1 execution failure, 2 usage or configuration error`;

export async function main(argv: string[]): Promise<number> {
  try {
    const request = parseRequest(argv);
    if (request.kind === 'help') {
      console.log(USAGE);
      return 0;
    }
    const command = request.command;
    const menu =
      command.kind === 'restore' && command.source.kind === 'select' ? command : undefined;
    if (menu && !(process.stdin.isTTY && process.stdout.isTTY))
      throw new UsageError('Non-interactive restore requires --file or --snapshot');
    const result = await run(command, {
      config: request.config,
      askBecomePass: request.askBecomePass,
      stdio: 'inherit',
      onEvent: progress,
      selectFile: chooseRestoreFile,
    });
    if (result.status === 'cancelled') {
      console.log('Restore cancelled.');
      return 0;
    }
    printResults(command.kind, result.rows);
    if (result.status === 'ok') return 0;
    console.error(
      command.kind === 'restore'
        ? 'Restore failed. Check the current and retained directories before taking further action.'
        : 'See the failed stage above. Use --target <alias> to limit a retry to one host.',
    );
    return 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    if (error instanceof UsageError) {
      console.error(USAGE);
      return 2;
    }
    return error instanceof ConfigError || error instanceof WorkspaceEditError ? 2 : 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && pathToFileURL(entry).href === import.meta.url)
  process.exitCode = await main(process.argv.slice(2));
