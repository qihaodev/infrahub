import { Ajv } from 'ajv';
import { Type, type Static, type TProperties } from 'typebox';
import { inputIssue } from '../config/plain-data.ts';
import { IDENTIFIER, SSH_ALIAS } from '../config/declaration.ts';
import { ConfigError } from '../config/issues.ts';

const object = <P extends TProperties>(fields: P) =>
  Type.Object(fields, { additionalProperties: false });
const alias = Type.String({ pattern: SSH_ALIAS.source });
const identifier = Type.String({ pattern: IDENTIFIER.source });
const path = Type.String({ minLength: 1 });
const instance = object({ service: identifier, target: alias });
const filters = object({ service: Type.Optional(identifier), target: Type.Optional(alias) });
const source = Type.Union([
  object({ kind: Type.Literal('select') }),
  object({ kind: Type.Literal('file'), path }),
  object({ kind: Type.Literal('snapshot'), id: identifier }),
]);
const schemas = {
  bootstrap: object({ kind: Type.Literal('bootstrap'), target: Type.Optional(alias) }),
  check: object({ kind: Type.Literal('check'), filters }),
  deploy: object({ kind: Type.Literal('deploy'), filters }),
  backup: object({ kind: Type.Literal('backup'), instance }),
  'backup-pull': object({
    kind: Type.Literal('backup-pull'),
    instance,
    snapshot: Type.Optional(identifier),
    output: Type.Optional(path),
  }),
  restore: object({ kind: Type.Literal('restore'), instance, source, replace: Type.Boolean() }),
};
export type Instance = Static<typeof instance>;
export type Source = Static<typeof source>;
export type Command = Static<(typeof schemas)[keyof typeof schemas]>;
const ajv = new Ajv({ ownProperties: true });
const validInstance = ajv.compile(instance);
export function validateInstance(value: Instance) {
  if (inputIssue(value) || !validInstance(value)) throw new ConfigError(['Invalid instance']);
}
const validators = new Map(
  Object.entries(schemas).map(([kind, schema]) => [kind, ajv.compile<unknown>(schema)]),
);

export function validateCommand(command: Command): void {
  const issue = inputIssue(command, true);
  if (issue) throw new ConfigError([issue]);
  const validate = validators.get(command?.kind);
  if (!validate?.(command)) {
    const field = validate?.errors?.[0]?.instancePath;
    if (field?.endsWith('/target')) throw new ConfigError(['Invalid SSH alias']);
    if (field === '/snapshot') throw new ConfigError(['Invalid snapshot ID']);
    throw new ConfigError([`Invalid command${field ? ` at ${field}` : ''}`]);
  }
  if (command.kind === 'backup-pull' && command.output !== undefined && !command.snapshot)
    throw new ConfigError(['--output requires --snapshot and a file path']);
}
