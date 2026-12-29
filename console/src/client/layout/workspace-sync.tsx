import { useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { Update } from '../../shared/operations.ts';
import { Button } from '../components/button.tsx';
import { hostsQuery } from '../features/hosts/hosts.ts';
import { inventoryQuery } from '../features/inventory/inventory.ts';
import { ExecutionContext, useExecution } from '../features/operations/use-execution.ts';

const SyncContext = createContext<{
  isFetching: boolean;
  refresh: (options?: { throwOnError?: boolean }) => Promise<void>;
  saved: (warning?: string) => void;
} | null>(null);

export function useWorkspaceSync() {
  return use(SyncContext)!;
}

export function WorkspaceSync({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const { refetch, isFetching } = useQuery(inventoryQuery);
  const [warning, setWarning] = useState<string>();
  const connected = useRef(false);
  const { state, receive, disconnect } = useExecution();
  const onUpdate = useEffectEvent(receive);
  const onDisconnect = useEffectEvent(disconnect);

  const refresh = useCallback(
    async (options?: { throwOnError?: boolean }) => {
      // Refetch alone can reuse an initial request started before a file change.
      const hosts = { queryKey: hostsQuery.queryKey };
      await Promise.all([
        client.cancelQueries({ queryKey: inventoryQuery.queryKey }),
        client.cancelQueries(hosts),
      ]);
      await Promise.all([refetch(options), client.invalidateQueries(hosts)]);
    },
    [client, refetch],
  );

  function saved(message?: string) {
    if (message) setWarning(message);
    // Check the stream at save completion, not when the dialog submitted.
    if (!connected.current) void refresh();
  }

  useEffect(() => {
    const stream = new EventSource('/api/events');
    // The first snapshot follows watcher registration. If SSE stalls, keep browsing available.
    const fallback = window.setTimeout(() => void refresh(), 1500);
    stream.addEventListener('error', () => {
      connected.current = false;
      onDisconnect();
    });
    stream.addEventListener('message', ({ data }) => {
      const update: Update = JSON.parse(data);
      onUpdate(update);
      if ('changed' in update) {
        void refresh();
      } else if ('job' in update && !connected.current) {
        window.clearTimeout(fallback);
        connected.current = true;
        void refresh();
      }
    });
    return () => {
      window.clearTimeout(fallback);
      stream.close();
      connected.current = false;
    };
  }, [refresh]);

  return (
    <ExecutionContext value={state}>
      <SyncContext value={{ refresh, saved, isFetching }}>
        {children}
        {warning && (
          <div
            role="alert"
            className="panel fixed top-4 right-4 z-30 flex max-w-[calc(100%-2rem)] items-start gap-3 p-4 text-sm shadow-lg sm:max-w-md"
          >
            <p className="whitespace-pre-line wrap-anywhere">配置已保存。{warning}</p>
            <Button
              variant="ghost"
              size="icon"
              aria-label="关闭提示"
              onClick={() => setWarning(undefined)}
            >
              <X />
            </Button>
          </div>
        )}
      </SyncContext>
    </ExecutionContext>
  );
}
