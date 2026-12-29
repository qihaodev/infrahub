import type { InstanceChange, InstanceEditor, InstancePreview } from '@infrahub/infra';
import { useQuery } from '@tanstack/react-query';
import { use, useState } from 'react';
import { ScopeSelect } from '../../components/scope-select.tsx';
import { EditDialog } from '../edits/edit-dialog.tsx';
import { useDraft } from '../edits/editor.ts';
import { inventoryQuery, reference } from '../inventory/inventory.ts';
import { ExecutionContext } from '../operations/use-execution.ts';
import { openInstance, sameDependencies, type Draft, type InstanceEdit } from './instances.ts';

export type { InstanceEdit };

const titles = { add: '添加实例', edit: '编辑依赖', remove: '解绑实例' };

export function InstanceDialog({ edit, onClose }: { edit: InstanceEdit; onClose: () => void }) {
  const { busy } = use(ExecutionContext)!;
  const { data, isError, isFetching } = useQuery(inventoryQuery);
  const [snapshot] = useState(data?.revision);
  const { name } = edit.kind === 'add' ? edit : edit.instance;
  const {
    draft: state,
    setDraft,
    error,
  } = useDraft((signal) =>
    openInstance(edit, name ? data?.byName.get(name)?.use : undefined, signal),
  );
  const stale = snapshot !== data?.revision;
  const disabled = busy || isFetching || isError;
  const removing = edit.kind === 'remove';
  const change = state && buildChange(edit, state.editor, state.draft);

  return (
    <EditDialog
      resource="instances"
      title={titles[edit.kind]}
      description={
        <>
          {edit.kind === 'add' ? '将逻辑服务绑定到主机。' : reference(edit.instance)}
          {removing && ' · 仅解除本地绑定，不删除主机或服务，不改动远端资源。'}
        </>
      }
      confirmLabel={removing ? '确认解绑' : '确认保存'}
      disabled={disabled}
      stale={stale}
      onClose={onClose}
      loadError={error}
      revision={state?.editor.revision}
      ready={!!change}
      readChange={() => change!}
      renderPreview={(review) => <Preview review={review} />}
    >
      {(pending) =>
        state && !removing ? (
          <InstanceFields
            edit={edit}
            editor={state.editor}
            draft={state.draft}
            disabled={disabled || stale || pending}
            onChange={(draft) => setDraft({ ...state, draft })}
          />
        ) : null
      }
    </EditDialog>
  );
}

function buildChange(
  edit: InstanceEdit,
  editor: InstanceEditor,
  draft: Draft,
): InstanceChange | undefined {
  const { name, target, dependencies } = draft;
  if (edit.kind === 'remove') return { kind: 'remove', name, target };
  const service = editor.services.find((item) => item.name === name);
  if (!service || !editor.hosts.includes(target)) return;
  if (
    edit.kind === 'add' &&
    editor.instances.some((item) => reference(item) === reference(draft))
  ) {
    return;
  }
  if (!service.roles.every(({ role, candidates }) => candidates.includes(dependencies[role])))
    return;
  if (edit.kind === 'edit' && sameDependencies(edit.instance.dependencies, dependencies)) return;
  return { kind: edit.kind, name, target, dependencies };
}

function InstanceFields({
  edit,
  editor,
  draft,
  disabled,
  onChange,
}: {
  edit: InstanceEdit;
  editor: InstanceEditor;
  draft: Draft;
  disabled: boolean;
  onChange: (draft: Draft) => void;
}) {
  const { name, target, dependencies } = draft;
  const service = editor.services.find((item) => item.name === name);
  const bound = new Set(editor.instances.map(reference));
  const names = editor.services.map((item) => item.name);
  const hosts = editor.hosts.filter((host) =>
    (name ? [name] : names).some((item) => !bound.has(`${item}@${host}`)),
  );
  const services = names.filter((item) =>
    (target ? [target] : editor.hosts).some((host) => !bound.has(`${item}@${host}`)),
  );
  if (edit.kind === 'add' && (!hosts.length || !services.length)) {
    if (!editor.hosts.length) return <p role="status">请先添加主机。</p>;
    if (!names.length) return <p role="status">请先添加逻辑服务。</p>;
    return <p role="status">没有可新增的绑定。</p>;
  }
  return (
    <div className="space-y-4">
      {edit.kind === 'add' && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="min-w-0">
            <ScopeSelect
              label="主机"
              placeholder="请选择主机"
              options={hosts}
              value={target}
              disabled={disabled || !!edit.target}
              onValueChange={(next) => {
                if (next) onChange({ ...draft, target: next });
              }}
            />
          </div>
          <div className="min-w-0">
            <ScopeSelect
              label="逻辑服务"
              placeholder="请选择服务"
              options={services}
              value={name}
              disabled={disabled || !!edit.name}
              onValueChange={(next) => {
                if (next && next !== name) onChange({ name: next, target, dependencies: {} });
              }}
            />
          </div>
          {!edit.target && !edit.name && name && target && (
            <button
              type="button"
              className="text-left text-xs text-accent sm:col-span-2"
              disabled={disabled}
              onClick={() => onChange({ name: '', target: '', dependencies: {} })}
            >
              重新选择主机和服务
            </button>
          )}
        </div>
      )}
      {service && (
        <p className="text-secondary">
          服务实现：{service.use}
          {service.roles.length === 0 && ' · 无依赖'}
        </p>
      )}
      {service?.roles.map(({ role, use: provider, candidates }) => (
        <div key={role}>
          <ScopeSelect
            label={`依赖角色：${role}`}
            placeholder={candidates.length ? '请选择依赖实例' : '暂无可选实例'}
            options={candidates}
            value={dependencies[role] ?? ''}
            disabled={disabled || !candidates.length}
            onValueChange={(value) =>
              onChange({ ...draft, dependencies: { ...dependencies, [role]: value } })
            }
          />
          {!candidates.length && (
            <p className="mt-2 text-xs text-secondary">请先绑定服务实现为 {provider} 的实例。</p>
          )}
        </div>
      ))}
    </div>
  );
}

function Preview({ review }: { review: InstancePreview }) {
  return (
    <section className="space-y-3">
      <h3 className="font-medium">
        {review.name}@{review.target} · {review.use}
      </h3>
      <Dependencies label="变更前依赖" value={review.before} />
      <Dependencies label="变更后依赖" value={review.after} />
      {review.kind !== 'remove' && (
        <p className="text-secondary">保存仅更新本地声明，不会自动部署。</p>
      )}
    </section>
  );
}

function Dependencies({ label, value }: { label: string; value?: Draft['dependencies'] }) {
  const entries = Object.entries(value ?? {});
  return (
    <div className="space-y-2 rounded-lg bg-muted p-3">
      <h4 className="text-xs text-secondary">{label}</h4>
      {!entries.length && (value ? '无依赖' : '未绑定')}
      {entries.map(([role, provider]) => (
        <p key={role}>
          {role} → {provider}
        </p>
      ))}
    </div>
  );
}
