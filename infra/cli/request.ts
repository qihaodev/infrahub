import { parseArgs } from 'node:util';
import { validateCommand, type Command, type Instance, type Source } from '@infrahub/infra';
export class UsageError extends Error {}

function readOptions(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        service: { type: 'string', short: 's' },
        target: { type: 'string', short: 't' },
        output: { type: 'string' },
        snapshot: { type: 'string' },
        file: { type: 'string' },
        replace: { type: 'boolean' },
        config: { type: 'string' },
        'with-sudo-password': { type: 'boolean', short: 'K' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

type Options = ReturnType<typeof readOptions>['values'];
export function parseRequest(argv: string[]) {
  const { values, positionals } = readOptions(argv);
  if (values.help) return { kind: 'help' } as const;
  const command = parseCommand(positionals, values);
  validateCommand(command);
  return {
    kind: 'run',
    command,
    config: values.config,
    askBecomePass: values['with-sudo-password'] === true,
  } as const;
}

function parseCommand([name, ...args]: string[], options: Options): Command {
  if (options.output !== undefined && name !== 'backup-pull')
    throw new UsageError('--output is only valid for backup-pull');
  if (options.replace && name !== 'restore')
    throw new UsageError('--replace is only valid for restore');
  switch (name) {
    case 'check':
    case 'deploy':
      rejectPositionals(name, args);
      rejectRestoreSource(options);
      return { kind: name, filters: { service: options.service, target: options.target } };
    case 'bootstrap':
      rejectPositionals(name, args);
      rejectServiceFilter(name, options);
      rejectRestoreSource(options);
      return { kind: name, target: options.target };
    case 'backup': {
      const instance = parseInstance(name, args, options);
      rejectRestoreSource(options);
      return { kind: name, instance };
    }
    case 'backup-pull': {
      const instance = parseInstance(name, args, options);
      if (options.file !== undefined) throw new UsageError('backup-pull does not accept --file');

      return {
        kind: name,
        instance,
        snapshot: options.snapshot,
        output: options.output,
      };
    }
    case 'restore':
      return {
        kind: name,
        instance: parseInstance(name, args, options),
        source: restoreSource(options),
        replace: options.replace === true,
      };
    case undefined:
      throw new UsageError('Missing command');
    default:
      throw new UsageError(`Unknown command: ${name}`);
  }
}

function rejectPositionals(name: string, args: string[]) {
  if (args.length) throw new UsageError(`${name} does not accept positional arguments`);
}
function rejectServiceFilter(name: string, options: Options) {
  if (options.service !== undefined) throw new UsageError(`${name} does not accept --service`);
}
function rejectRestoreSource({ snapshot, file }: Options) {
  if (snapshot !== undefined || file !== undefined)
    throw new UsageError(
      '--snapshot and --file are only valid for restore; this command does not accept a restore source',
    );
}
function parseInstance(name: string, args: string[], options: Options): Instance {
  if (args.length)
    throw new UsageError(`${name} does not accept positional service names; use -s/--service`);
  const service = options.service;
  if (!service) throw new UsageError(`${name} requires -s/--service <name>`);
  if (!options.target) throw new UsageError(`${name} requires -t/--target <alias>`);
  return { service, target: options.target };
}
function restoreSource({ file, snapshot }: Options): Source {
  if (file === undefined && snapshot === undefined) return { kind: 'select' };
  if (file && snapshot === undefined) return { kind: 'file', path: file };
  if (snapshot && file === undefined) return { kind: 'snapshot', id: snapshot };
  throw new UsageError('restore requires --snapshot or --file, and only one may be selected');
}
