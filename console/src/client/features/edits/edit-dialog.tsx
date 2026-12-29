import type {
  HostChange,
  HostPreview,
  InstanceChange,
  InstancePreview,
  ServiceChange,
  ServicePreview,
  WorkspaceRestore,
  WorkspaceRestorePreview,
} from '@infrahub/infra';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../../components/button.tsx';
import { request } from '../../api.ts';
import { useWorkspaceSync } from '../../layout/workspace-sync.tsx';
import { inventoryQuery } from '../inventory/inventory.ts';

type Resources = {
  history: { change: WorkspaceRestore; preview: WorkspaceRestorePreview };
  hosts: { change: HostChange; preview: HostPreview };
  services: { change: ServiceChange; preview: ServicePreview };
  instances: { change: InstanceChange; preview: InstancePreview };
};

type Props<K extends keyof Resources> = {
  resource: K;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  revision?: string;
  disabled: boolean;
  stale: boolean;
  ready?: boolean;
  loadError?: Error;
  onClose: () => void;
  onConflict?: () => void;
  readChange: (form: FormData) => Resources[K]['change'];
  checkPreview?: (review: Resources[K]['preview'], change: Resources[K]['change']) => void;
  renderPreview: (review: Resources[K]['preview']) => ReactNode;
  children: (pending: boolean) => ReactNode;
};

export function EditDialog<K extends keyof Resources>(props: Props<K>) {
  const { resource, revision, disabled, stale, loadError, onClose } = props;
  const { saved } = useWorkspaceSync();
  const { error: refreshError } = useQuery(inventoryQuery);
  const trigger = useRef<HTMLElement | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [review, setReview] = useState<{ body: string; summary: Resources[K]['preview'] }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error>();
  const saving = pending && !!review;
  const blocked = disabled || stale || pending || !revision || !!loadError;

  useLayoutEffect(() => {
    if (review) title.current?.focus();
  }, [review]);

  async function preview(form: HTMLFormElement) {
    if (blocked || review || props.ready === false) return;
    setPending(true);
    setError(undefined);
    try {
      const change = props.readChange(new FormData(form));
      // Confirm exactly the previewed input, not a second reading of the form.
      const body = JSON.stringify({ revision, change });
      const summary = await request<Resources[K]['preview']>(`/${resource}/preview`, body);
      props.checkPreview?.(summary, change);
      setReview({ body, summary });
    } catch (reason) {
      setError(reason as Error);
      if (reason instanceof Error && reason.cause === 409) props.onConflict?.();
    } finally {
      setPending(false);
    }
  }

  async function save() {
    if (!review || blocked || error) return;
    setPending(true);
    try {
      const result = await request<{ ok: true; warning?: string }>(
        `/${resource}/save`,
        review.body,
      );
      if (!result.ok) throw new Error('无法确认保存结果，请刷新声明。');
      saved(result.warning);
      onClose();
    } catch (reason) {
      setError(reason as Error);
      if (reason instanceof Error && reason.cause === 409) props.onConflict?.();
      setPending(false);
    }
  }

  return (
    <Dialog.Root open onOpenChange={(open) => !open && !saving && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 z-20 max-h-[92dvh] w-[calc(100%-2rem)] max-w-xl -translate-1/2 space-y-4 overflow-y-auto rounded-xl bg-card p-4 text-sm shadow-xl sm:p-6"
          onOpenAutoFocus={() => {
            if (document.activeElement instanceof HTMLElement)
              trigger.current = document.activeElement;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
        >
          <Dialog.Title ref={title} tabIndex={-1} className="text-xl font-semibold outline-none">
            {props.title}
            {review && ' · 确认预览'}
          </Dialog.Title>
          <Dialog.Description className="text-secondary">{props.description}</Dialog.Description>
          {!revision && !loadError && <p role="status">正在加载…</p>}
          <form
            hidden={!!review}
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              void preview(event.currentTarget);
            }}
          >
            <fieldset
              className="mb-4 min-w-0 space-y-4 empty:hidden"
              disabled={pending || !!review}
            >
              {props.children(pending)}
            </fieldset>
            <div className="flex justify-end gap-2 border-t pt-4">
              <Dialog.Close asChild>
                <Button>取消</Button>
              </Dialog.Close>
              <Button type="submit" variant="primary" disabled={blocked || props.ready === false}>
                {pending ? '预览中…' : '预览变更'}
              </Button>
            </div>
          </form>
          {review && (
            <>
              {props.renderPreview(review.summary)}
              <div className="flex justify-end gap-2 border-t pt-4">
                <Button
                  disabled={saving}
                  onClick={() => {
                    setReview(undefined);
                    setError(undefined);
                    title.current?.focus();
                  }}
                >
                  返回
                </Button>
                <Button
                  variant="primary"
                  disabled={blocked || !!error}
                  onClick={(event) => {
                    if (event.detail < 2) void save();
                  }}
                >
                  {saving ? '保存中…' : props.confirmLabel}
                </Button>
              </div>
            </>
          )}
          {(loadError || error) && (
            <p role="alert" className="text-red-500">
              {(loadError ?? error)?.message}
            </p>
          )}
          {!saving && stale && (
            <p role="alert">
              {resource === 'history'
                ? '配置或版本已变化，请关闭后重新选择。'
                : '配置已变化，当前输入已保留。请复制需要的内容，关闭后重新编辑。'}
            </p>
          )}
          {resource !== 'history' && refreshError ? (
            <p role="alert" className="whitespace-pre-line">
              声明刷新失败，当前输入已保留，暂时无法提交。{refreshError.message}
            </p>
          ) : (
            !stale && disabled && <p role="alert">暂时无法变更，请检查任务和工作区状态。</p>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
