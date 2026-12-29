import {
  ChevronDown,
  Copy,
  Download,
  FileText,
  FolderOpen,
  History,
  RefreshCw,
} from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { request } from '../../api.ts';
import { Button } from '../../components/button.tsx';
import { useWorkspaceSync } from '../../layout/workspace-sync.tsx';

async function copyPath() {
  const clipboard = navigator.clipboard;
  if (!clipboard) throw new Error('浏览器不支持访问剪贴板。');

  const path = request<{ path: string }>('/workspace/path', {}).then((result) => result.path);
  if (typeof clipboard.write === 'function' && typeof ClipboardItem !== 'undefined') {
    // Safari requires write() during the click, before the path request resolves.
    const text = path.then((value) => new Blob([value], { type: 'text/plain' }));
    await Promise.all([text, clipboard.write([new ClipboardItem({ 'text/plain': text })])]);
  } else {
    await clipboard.writeText(await path);
  }
}

async function exportConfig(filename: string) {
  const response = await fetch('/api/workspace/export', {
    method: 'POST',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'X-InfraHub': 'console', 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new Error(result?.error ?? '无法导出配置副本。');
  }
  const blob = await response.blob();
  if (blob.type.split(';')[0] !== 'text/yaml') throw new Error('导出内容不是 YAML 文件。');

  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function WorkspaceMenu({ source, onHistory }: { source: string; onHistory: () => void }) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const { refresh, isFetching } = useWorkspaceSync();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const filename = source.split(/[/\\]/).pop() || 'infra.yml';

  async function run(action: () => Promise<unknown>, success?: string) {
    setPending(true);
    setError('');
    setNotice('');
    try {
      await action();
      if (success) setNotice(success);
      else menu.current?.hidePopover();
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'NotAllowedError') {
        setError('无法复制文件路径，请检查剪贴板权限。');
      } else {
        setError(cause instanceof Error ? cause.message : '操作失败，请重试。');
      }
    } finally {
      setPending(false);
    }
  }

  const actions = [
    {
      label: '打开配置文件',
      icon: FileText,
      onClick: () => run(() => request('/workspace/open', {})),
    },
    {
      label: '在文件夹中显示',
      icon: FolderOpen,
      onClick: () => run(() => request('/workspace/reveal', {})),
    },
    { label: '复制文件路径', icon: Copy, onClick: () => run(copyPath, '已复制文件路径') },
    { label: '导出配置副本', icon: Download, onClick: () => run(() => exportConfig(filename)) },
    {
      label: '配置历史',
      icon: History,
      onClick: () => {
        menu.current?.hidePopover();
        onHistory();
      },
    },
    {
      label: '重新加载配置',
      icon: RefreshCw,
      disabled: isFetching,
      onClick: () => run(() => refresh({ throwOnError: true })),
    },
  ];

  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="md:w-auto md:min-w-0 md:shrink md:px-2 [anchor-name:--workspace]"
        popoverTarget={id}
        aria-label={`配置文件：${filename}`}
        title={source}
      >
        <FileText className="md:hidden" />
        <span className="hidden max-w-56 truncate font-mono text-xs md:block">{filename}</span>
        <ChevronDown className="hidden shrink-0 md:block" />
      </Button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        className="panel absolute inset-auto top-14 right-2 m-0 max-h-[calc(100dvh-4rem)] w-52 overflow-y-auto p-1 text-foreground shadow-md md:right-[anchor(--workspace_right,0.5rem)]"
        onBeforeToggle={(event) => {
          if (event.newState === 'open') {
            setError('');
            setNotice('');
          }
        }}
      >
        {actions.map(({ label, icon: Icon, onClick, disabled }) => (
          <Button
            key={label}
            variant="ghost"
            className="h-10 w-full justify-start px-3 text-foreground"
            disabled={pending || disabled}
            onClick={onClick}
          >
            <Icon className="text-secondary" />
            {label}
          </Button>
        ))}
        {error && (
          <p role="alert" className="p-2 text-sm text-red-500">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="p-2 text-sm text-accent">
            {notice}
          </p>
        )}
      </div>
    </>
  );
}
