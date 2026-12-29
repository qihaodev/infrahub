import type { ServicePreview } from '@infrahub/infra';
import { useRef } from 'react';
import { ScopeSelect } from '../../components/scope-select.tsx';
import { EditDialog } from '../edits/edit-dialog.tsx';
import { useDraft } from '../edits/editor.ts';
import { ConfigFields } from './config-fields.tsx';
import {
  checkRemoval,
  openService,
  serviceChange,
  type Draft,
  type ServiceEdit,
} from './services.ts';

const titles = { add: '添加服务', edit: '编辑配置', remove: '移除服务' };

export function ServiceDialog({
  edit,
  disabled,
  stale,
  onClose,
}: {
  edit: ServiceEdit;
  disabled: boolean;
  stale: boolean;
  onClose: () => void;
}) {
  const { draft, setDraft, error } = useDraft((signal) => openService(edit, signal));
  const removing = edit.kind === 'remove';
  const definition = draft?.definitions.find((item) => item.use === draft.use);
  return (
    <EditDialog
      resource="services"
      title={titles[edit.kind]}
      description={
        <>
          {edit.kind === 'add' ? '添加逻辑服务，不绑定主机。' : `${edit.name} · ${edit.use}`}
          {removing && ' · 仅移除本地服务声明，不删除远端资源。'}
        </>
      }
      confirmLabel={removing ? '确认移除' : '确认保存'}
      disabled={disabled}
      stale={stale}
      onClose={onClose}
      loadError={error}
      revision={draft?.revision}
      ready={removing || !!definition}
      readChange={() => serviceChange(edit, draft)}
      checkPreview={removing ? (review) => checkRemoval(review, edit.use) : undefined}
      renderPreview={(review) => <Preview review={review} />}
    >
      {(pending) =>
        draft && !removing && definition ? (
          <>
            {edit.kind === 'add' && (
              <AddFields draft={draft} disabled={pending} onChange={setDraft} />
            )}
            <p className="text-secondary">{definition.description}</p>
            <ConfigFields
              key={definition.use}
              schema={definition.config}
              value={draft.config}
              onChange={(config) => setDraft({ ...draft, config })}
            />
          </>
        ) : null
      }
    </EditDialog>
  );
}

function AddFields({
  draft,
  disabled,
  onChange,
}: {
  draft: Draft;
  disabled: boolean;
  onChange: (next: Draft) => void;
}) {
  const drafts = useRef(new Map<string, Draft['config']>());
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div className="min-w-0">
        <ScopeSelect
          label="服务实现"
          options={draft.definitions.map((item) => item.use)}
          value={draft.use}
          disabled={disabled}
          onValueChange={(use) => {
            if (!use || use === draft.use) return;
            drafts.current.set(draft.use, draft.config);
            onChange({ ...draft, use, config: drafts.current.get(use) ?? {} });
          }}
        />
      </div>
      <label className="min-w-0">
        服务名称
        <input
          className="field mt-2 w-full text-foreground"
          required
          value={draft.customName ?? draft.use}
          onChange={(event) => onChange({ ...draft, customName: event.target.value })}
        />
      </label>
    </div>
  );
}

function Preview({ review }: { review: ServicePreview }) {
  return (
    <section className="space-y-3">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-lg bg-muted p-3 [&>dt]:text-secondary">
        <dt>逻辑服务</dt>
        <dd>{review.name}</dd>
        <dt>服务实现</dt>
        <dd>{review.use}</dd>
        <dt>变更字段</dt>
        <dd>{review.fields.join('、') || '无'}</dd>
        <dt>影响实例</dt>
        <dd>{review.targets.map((target) => `${review.name}@${target}`).join('、') || '无'}</dd>
      </dl>
      <p className="text-secondary">保存仅更新本地声明，不会自动部署。</p>
    </section>
  );
}
