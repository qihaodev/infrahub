import * as Dialog from '@radix-ui/react-dialog';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Outlet, useLocation } from '@tanstack/react-router';
import {
  AlertCircle,
  ChevronRight,
  LoaderCircle,
  Menu,
  Moon,
  RefreshCw,
  Sun,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { request } from '../api.ts';
import { Button } from '../components/button.tsx';
import { WorkspaceMenu } from '../features/edits/workspace-menu.tsx';
import { HistoryDialog } from '../features/edits/history-dialog.tsx';
import { DetailsProvider } from '../features/inventory/details.tsx';
import { inventoryQuery, MissingDeclaration } from '../features/inventory/inventory.ts';
import { Operations } from '../features/operations/operations.tsx';
import { Navigation, pages } from './navigation.tsx';
import { useWorkspaceSync, WorkspaceSync } from './workspace-sync.tsx';

function ThemeSwitch() {
  const [dark, setDark] = useState(() => {
    const saved = localStorage.getItem('theme');
    return saved ? saved === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  });
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={dark ? '切换到浅色' : '切换到深色'}
      onClick={() => {
        localStorage.setItem('theme', dark ? 'light' : 'dark');
        setDark(!dark);
      }}
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}

export function Shell() {
  return (
    <WorkspaceSync>
      <Layout />
    </WorkspaceSync>
  );
}

function WorkspaceSetup({ source, onHistory }: { source: string; onHistory: () => void }) {
  const { refresh, saved, isFetching } = useWorkspaceSync();
  const create = useMutation({
    mutationFn: () => request('/workspace/initialize', {}),
    retry: false,
    networkMode: 'always',
    onSuccess: () => saved(),
  });
  const disabled = create.isPending || isFetching;
  return (
    <section className="panel flex flex-col items-center gap-4 px-4 py-10 text-center">
      <h1 className="text-lg font-semibold">尚未创建部署声明</h1>
      <p className="max-w-full text-sm wrap-anywhere text-secondary">
        将在本地创建空的 <code>{source}</code>，不修改 SSH 配置，也不连接主机。
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="primary" disabled={disabled} onClick={() => create.mutate()}>
          {create.isPending ? '正在初始化…' : '初始化工作区'}
        </Button>
        <Button disabled={disabled} onClick={onHistory}>
          从历史版本恢复
        </Button>
        <Button disabled={disabled} onClick={() => refresh()}>
          重新加载
        </Button>
      </div>
      {create.error && (
        <p className="text-sm text-red-500" role="alert">
          {create.error.message}
        </p>
      )}
    </section>
  );
}

function Layout() {
  const location = useLocation();
  const { refresh } = useWorkspaceSync();
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState(false);
  const showHistory = () => setHistory(true);
  const query = useQuery(inventoryQuery);
  const { data } = query;
  const title = pages.find((page) => page.to === location.pathname)?.text ?? '主机详情';
  return (
    <div className="min-h-dvh lg:pl-56">
      <aside className="fixed inset-y-0 left-0 hidden w-56 border-r lg:block">
        <Navigation data={data} />
      </aside>
      <header className="flex h-16 items-center gap-1 border-b bg-card px-2 sm:gap-3 sm:px-8">
        <Dialog.Root open={open} onOpenChange={setOpen}>
          <Dialog.Trigger asChild>
            <Button className="lg:hidden" variant="ghost" size="icon" aria-label="打开导航">
              <Menu />
            </Button>
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="overlay" />
            <Dialog.Content
              className="fixed inset-y-0 left-0 z-20 w-64"
              aria-describedby={undefined}
            >
              <Dialog.Title className="sr-only">导航</Dialog.Title>
              <Navigation data={data} close={() => setOpen(false)} />
              <Dialog.Close asChild>
                <Button
                  className="absolute top-3 right-3"
                  variant="ghost"
                  size="icon"
                  aria-label="关闭导航"
                >
                  <X />
                </Button>
              </Dialog.Close>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
        <span className="hidden text-sm text-secondary sm:inline">Console</span>
        <ChevronRight className="hidden size-3.5 text-secondary sm:block" />
        <span className="truncate text-sm font-medium sm:shrink-0">{title}</span>
        <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1 sm:shrink sm:gap-2">
          {data && <WorkspaceMenu source={data.source} onHistory={showHistory} />}
          <ThemeSwitch />
          <Operations />
        </div>
      </header>
      {history && <HistoryDialog onClose={() => setHistory(false)} />}
      <main className="mx-auto max-w-[1460px] px-4 py-6 sm:px-8 sm:py-8">
        {data && query.isError && (
          <div role="alert" className="panel mb-5 flex flex-wrap items-center gap-3 p-4 text-sm">
            <p className="flex-1 whitespace-pre-line">
              声明刷新失败，当前显示上次加载的内容。{query.error.message}
            </p>
            <Button onClick={showHistory}>从历史版本恢复</Button>
            <Button onClick={() => refresh()} disabled={query.isFetching}>
              重新加载
            </Button>
          </div>
        )}
        {data ? (
          <DetailsProvider model={data}>
            <Outlet />
          </DetailsProvider>
        ) : query.error instanceof MissingDeclaration ? (
          <WorkspaceSetup source={query.error.source} onHistory={showHistory} />
        ) : query.isError ? (
          <section className="panel flex flex-col items-center gap-4 p-10 text-center" role="alert">
            <AlertCircle className="text-amber-600" />
            <h1 className="text-lg font-semibold">无法加载声明</h1>
            <p className="max-w-full text-sm whitespace-pre-line text-secondary">
              {query.error.message}
            </p>
            <p className="text-sm text-secondary">
              默认读取 infra/infra.yml，也可以在启动时用 --config 指定声明。
            </p>
            <div className="flex flex-wrap justify-center gap-2">
              <Button onClick={showHistory}>从历史版本恢复</Button>
              <Button onClick={() => refresh()} disabled={query.isFetching}>
                重新加载
              </Button>
            </div>
          </section>
        ) : (
          <div role="status" className="flex justify-center gap-2 py-16">
            <LoaderCircle className="animate-spin" />
            正在加载声明
          </div>
        )}
      </main>
    </div>
  );
}

export function Heading({ title, subtitle }: { title: string; subtitle: string }) {
  const { refresh, isFetching } = useWorkspaceSync();
  return (
    <div className="mb-6 grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1.5">
      <h1 className="min-w-0 text-2xl font-semibold tracking-tight">{title}</h1>
      <p className="col-span-2 row-start-2 text-sm text-secondary sm:col-span-1">{subtitle}</p>
      <Button
        className="col-start-2 row-start-1 sm:row-span-2"
        onClick={() => refresh()}
        disabled={isFetching}
      >
        <RefreshCw className={isFetching ? 'animate-spin' : ''} />
        刷新声明
      </Button>
    </div>
  );
}
