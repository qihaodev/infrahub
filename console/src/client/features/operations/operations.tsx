import * as Dialog from '@radix-ui/react-dialog';
import { History, LoaderCircle, Play, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { use, type ReactNode } from 'react';
import { Button } from '../../components/button.tsx';
import { inventoryQuery } from '../inventory/inventory.ts';
import { BackupForm } from './backup-form.tsx';
import { OperationForm } from './operation-form.tsx';
import { RunProgress } from './run-progress.tsx';
import { ExecutionContext, type View } from './use-execution.ts';

export function Operations() {
  const inventory = useQuery(inventoryQuery);
  const {
    job,
    connected,
    view,
    setView,
    notice,
    preview,
    start,
    busy,
    submitting,
    scope,
    newOperation,
    submit,
  } = use(ExecutionContext)!;
  const model = inventory.isError ? undefined : inventory.data;
  const refreshing = inventory.isFetching;
  const running = job?.status === 'running';
  const canPreview = connected && !!model && !refreshing && !busy;
  return (
    <>
      {(job || start) && (
        <Button
          variant="ghost"
          size={busy ? 'default' : 'icon'}
          aria-label="最近任务"
          title="最近任务"
          onClick={() => setView('latest')}
        >
          {busy ? (
            <>
              <LoaderCircle className="motion-safe:animate-spin" />
              {!connected ? '等待同步' : running ? '执行中' : '提交中'}
            </>
          ) : (
            <History />
          )}
        </Button>
      )}
      {!busy && (
        <Button
          variant="primary"
          className="max-sm:px-2"
          disabled={!model || !model.hosts.length}
          onClick={() => newOperation()}
        >
          <Play />
          执行操作
        </Button>
      )}
      <OperationPanel view={view} close={() => setView(undefined)}>
        {!connected && (
          <p role="alert" className="my-4 text-sm text-secondary">
            正在连接本地控制台，任务状态可能已过期。请勿重复执行。
          </p>
        )}
        {view === 'latest' ? (
          <>
            {start?.status === 'failed' && (
              <div role="alert" className="mb-5 space-y-3 text-sm">
                <p>{start.error} 若连接中断，请先核对最近任务，避免重复执行。</p>
                <Button disabled={!canPreview} onClick={() => newOperation()}>
                  重新选择
                </Button>
              </div>
            )}
            {submitting && !running ? (
              <p role="status">正在等待任务快照…</p>
            ) : job ? (
              <RunProgress key={job.id} job={job} />
            ) : (
              <p>尚未收到任务记录。</p>
            )}
          </>
        ) : (
          <>
            {notice && (
              <p role="alert" className="mb-4 rounded-lg bg-amber-500/10 p-3 text-sm">
                {notice}
              </p>
            )}
            {!model ? (
              <p role="alert">无法读取声明，请检查配置。</p>
            ) : scope && 'instance' in scope ? (
              <BackupForm
                scope={scope}
                model={model}
                enabled={canPreview}
                preview={preview}
                onConfirm={submit}
              />
            ) : (
              <OperationForm
                scope={scope}
                model={model}
                enabled={canPreview}
                preview={preview}
                onConfirm={submit}
              />
            )}
          </>
        )}
      </OperationPanel>
    </>
  );
}

function OperationPanel({
  view,
  close,
  children,
}: {
  view?: View;
  close: () => void;
  children: ReactNode;
}) {
  const latest = view === 'latest';
  return (
    <Dialog.Root
      open={!!view}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="fixed inset-y-0 right-0 z-20 flex w-full max-w-[720px] flex-col bg-card shadow-xl">
          <div className="flex items-center justify-between gap-2 px-5 pt-5 pb-1 sm:px-8 sm:pt-8">
            <Dialog.Title className="text-xl font-semibold">
              {latest ? '最近任务' : '执行操作'}
            </Dialog.Title>
            <Dialog.Close asChild>
              <Button size="icon" variant="ghost" aria-label="关闭任务面板">
                <X />
              </Button>
            </Dialog.Close>
          </div>
          <div key={view} className="overflow-y-auto px-5 pb-5 sm:px-8 sm:pb-8">
            <Dialog.Description className="mb-6 text-sm text-secondary">
              {latest
                ? '关闭面板不会停止执行。任务结束前请保持本地 Console 进程运行。'
                : '先预览影响范围，确认执行后才会通过 SSH 连接主机。'}
            </Dialog.Description>
            {children}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
