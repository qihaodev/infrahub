import { Ajv } from 'ajv';
import { Type, type Static } from 'typebox';
import { SSH_ALIAS } from './declaration.ts';

// Restrict new directives to literal single tokens, not arbitrary OpenSSH expressions.
const connection = Type.Object(
  {
    hostname: Type.String({ pattern: '^[a-zA-Z0-9:][a-zA-Z0-9:._-]*$', maxLength: 253 }),
    port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
    user: Type.Optional(Type.String({ pattern: '^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$', maxLength: 128 })),
    identityFile: Type.Optional(
      Type.String({ pattern: '^(?:~/|/)[a-zA-Z0-9_./+-]+$', maxLength: 1024 }),
    ),
  },
  { additionalProperties: false },
);
const alias = Type.String({ pattern: SSH_ALIAS.source });
const change = Type.Union([
  Type.Object(
    { kind: Type.Literal('add'), alias, connection: Type.Optional(connection) },
    { additionalProperties: false },
  ),
  Type.Object({ kind: Type.Literal('edit'), alias, connection }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('remove'), alias }, { additionalProperties: false }),
]);
export type HostConnection = Static<typeof connection>;
export type HostChange = Static<typeof change>;
const ajv = new Ajv({ ownProperties: true });
export const validChange = ajv.compile<HostChange>(change);
export const validConnection = ajv.compile<HostConnection>(connection);

export type ManagedHost = {
  alias: string;
  instances: number;
  mode: 'local' | 'external' | 'readonly';
  connection?: HostConnection;
};
export type HostList = { revision: string; hosts: ManagedHost[]; hasSshConfig: boolean };
export type HostPreview = {
  alias: string;
  kind: HostChange['kind'];
  before?: HostConnection;
  after?: HostConnection;
  ssh: 'create' | 'update' | 'remove' | 'keep';
  createsSshConfig: boolean;
};
