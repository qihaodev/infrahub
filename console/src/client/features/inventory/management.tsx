import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { request } from '../../api.ts';
import { Button } from '../../components/button.tsx';

type Endpoint = { service: string; target: string };
type Tunnel = Endpoint & { url: string };

export function Management({ service, target }: Endpoint) {
  const { data, refetch, isLoading } = useQuery({
    queryKey: ['tunnels'],
    queryFn: ({ signal }) => request<Tunnel[]>('/tunnels', undefined, signal),
    retry: false,
    refetchInterval: 5000,
    gcTime: 0,
    networkMode: 'always',
  });
  const active = data?.find((item) => item.service === service && item.target === target);
  const [pending, setPending] = useState<'open' | 'close'>();
  const [error, setError] = useState<string>();
  const [link, setLink] = useState<string>();

  async function open() {
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    setPending('open');
    setError(undefined);
    setLink(undefined);
    try {
      const { url } = await request<{ url: string }>('/tunnels/open', { service, target });
      void refetch();
      if (tab && !tab.closed) tab.location.replace(url);
      else setLink(url);
    } catch (cause) {
      tab?.close();
      setError(`打开后台失败：${(cause as Error).message}`);
    } finally {
      setPending(undefined);
    }
  }

  async function close() {
    setPending('close');
    setError(undefined);
    try {
      await request<{ ok: true }>('/tunnels/close', { service, target });
      void refetch();
      setLink(undefined);
    } catch (cause) {
      setError(`关闭隧道失败：${(cause as Error).message}`);
    } finally {
      setPending(undefined);
    }
  }

  return (
    <section className="mt-5 space-y-2 border-b pb-5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={!!pending} onClick={open}>
          {pending === 'open' ? '正在打开…' : '打开后台'}
        </Button>
        {active && (
          <Button disabled={!!pending} onClick={close}>
            {pending === 'close' ? '正在关闭…' : '关闭隧道'}
          </Button>
        )}
        <span role="status" className="text-secondary">
          {isLoading && '查询隧道中…'}
          {data && (active ? '隧道已开启' : '隧道已关闭')}
        </span>
      </div>
      <p className="leading-6 text-secondary">
        需要 SSH 密钥或 SSH Agent，打开后请手动登录。隧道 30 分钟后到期，配置变化时自动关闭。
      </p>
      {link && link === active?.url && (
        <a className="text-accent underline" href={link} target="_blank" rel="noopener noreferrer">
          新窗口未打开，点击进入后台
        </a>
      )}
      {error && (
        <p role="alert" className="break-words text-red-500">
          {error}
        </p>
      )}
    </section>
  );
}
