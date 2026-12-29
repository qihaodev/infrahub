import type { HostChange, HostConnection, HostPreview, ManagedHost } from '@infrahub/infra';
import { useState, type ComponentProps } from 'react';
import { EditDialog } from '../edits/edit-dialog.tsx';

// Keep the host and revision from the same snapshot, even when SSE refreshes the list.
export type HostEdit = { revision: string } & (
  | { kind: 'add' }
  | { kind: 'edit' | 'remove'; host: ManagedHost }
);

const titles = { add: '添加主机', edit: '编辑连接', remove: '移除主机' };

export function HostDialog({
  edit,
  ...props
}: {
  edit: HostEdit;
  stale: boolean;
  disabled: boolean;
  onConflict: () => void;
  onClose: () => void;
}) {
  const removing = edit.kind === 'remove';
  return (
    <EditDialog
      {...props}
      resource="hosts"
      revision={edit.revision}
      title={titles[edit.kind]}
      description={
        <>
          {edit.kind === 'add' ? '将主机加入当前声明' : edit.host.alias}
          {removing && ' · 仅移除本地声明和对应的独立 SSH 配置，不删除私钥、远端资源或备份。'}
          {edit.kind === 'edit' &&
            edit.host.mode === 'external' &&
            ' · 将新建独立 SSH 配置，不修改共享规则。'}
        </>
      }
      confirmLabel={removing ? '确认移除' : '确认保存'}
      readChange={(form) => readChange(edit, form)}
      renderPreview={(review) => <Preview review={review} />}
    >
      {() => (removing ? null : <HostFields edit={edit} />)}
    </EditDialog>
  );
}

function readChange(edit: HostEdit, form: FormData): HostChange {
  if (edit.kind === 'remove') return { kind: 'remove', alias: edit.host.alias };
  const value = (name: string) => String(form.get(name) ?? '').trim();
  const alias = edit.kind === 'add' ? value('alias') : edit.host.alias;
  if (edit.kind === 'add' && value('mode') === 'reuse') return { kind: 'add', alias };
  const port = value('port');
  return {
    kind: edit.kind,
    alias,
    connection: {
      hostname: value('hostname'),
      port: port ? Number(port) : undefined,
      user: value('user') || undefined,
      identityFile: value('identityFile') || undefined,
    },
  };
}

function Field({ label, ...props }: ComponentProps<'input'> & { label: string }) {
  return (
    <label className="block min-w-0">
      {label}
      <input className="field mt-1.5 w-full text-foreground" {...props} />
    </label>
  );
}

function HostFields({ edit }: { edit: HostEdit }) {
  const adding = edit.kind === 'add';
  const connection = adding ? undefined : edit.host.connection;
  const [reuse, setReuse] = useState(adding);
  return (
    <>
      {adding && (
        <>
          <Field label="主机别名" name="alias" required />
          <fieldset className="flex flex-wrap gap-x-5 gap-y-2 accent-primary">
            <legend className="sr-only">SSH 配置</legend>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="mode"
                value="reuse"
                checked={reuse}
                onChange={() => setReuse(true)}
              />
              复用现有 SSH 配置
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="mode"
                value="new"
                checked={!reuse}
                onChange={() => setReuse(false)}
              />
              新建 SSH 配置
            </label>
          </fieldset>
        </>
      )}
      <fieldset disabled={reuse} hidden={reuse} className="min-w-0 space-y-4">
        <Field label="地址" name="hostname" required defaultValue={connection?.hostname} />
        <div className="grid grid-cols-2 gap-3">
          <Field
            label="端口"
            type="number"
            name="port"
            min={1}
            max={65535}
            defaultValue={adding ? 22 : connection?.port}
          />
          <Field label="用户" name="user" defaultValue={adding ? 'root' : connection?.user} />
        </div>
        <Field
          label="私钥路径"
          name="identityFile"
          defaultValue={connection?.identityFile}
          pattern="(?!.*-----BEGIN).*"
          title="仅填写文件路径"
        />
        <p className="text-xs text-secondary">
          端口、用户和私钥路径可留空。私钥仅填写以 / 或 ~/ 开头的路径，不要粘贴私钥内容。
        </p>
      </fieldset>
    </>
  );
}

const actions = {
  create: '新建独立 SSH 配置',
  update: '更新独立 SSH 配置',
  remove: '移除独立 SSH 配置',
  keep: '保留现有 SSH 配置',
};

function Preview({ review }: { review: HostPreview }) {
  return (
    <section className="space-y-3">
      <h3 className="font-medium">
        {review.alias} · {actions[review.ssh]}
      </h3>
      {review.before && <Connection label="变更前" connection={review.before} />}
      {review.after && <Connection label="变更后" connection={review.after} />}
      {review.ssh !== 'keep' && (
        <p className="text-xs text-secondary">
          仅变更独立的 Host 块，其他 SSH 规则仍可能影响实际连接。
        </p>
      )}
      {review.createsSshConfig && (
        <p className="rounded-lg bg-amber-500/10 p-3 leading-relaxed">
          将在声明旁首次创建 ssh_config。整个工作区将使用此文件，不再自动读取默认 SSH 配置。
        </p>
      )}
    </section>
  );
}

function Connection({ label, connection }: { label: string; connection: HostConnection }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg bg-muted p-3 [&>dt]:text-secondary">
      <dt className="col-span-full text-xs">{label}</dt>
      <dt>地址</dt>
      <dd>{connection.hostname}</dd>
      <dt>端口</dt>
      <dd>{connection.port ?? '—'}</dd>
      <dt>用户</dt>
      <dd>{connection.user ?? '—'}</dd>
      <dt>私钥路径</dt>
      <dd>{connection.identityFile ?? '—'}</dd>
    </dl>
  );
}
