import { useMutation } from '@tanstack/react-query';
import { createContext, useEffect, useEffectEvent, useState } from 'react';
import {
  logLimit,
  type Action,
  type BackupAction,
  type Job,
  type Review,
  type SshPassword,
  type Update,
} from '../../../shared/operations.ts';
import { request } from '../../api.ts';

const expiredNotice = '预览已过期，请重新预览。';

export type View = 'new' | 'latest';
export type OperationScope =
  | { kind: 'check' | 'bootstrap'; target: string }
  | { kind: 'deploy'; target: string; service: string };
export type Confirm = (id: string, sshPassword?: SshPassword) => void;
type Submission =
  | { id: string; status: 'pending' | 'accepted' }
  | { id: string; status: 'failed'; error: string };

export const ExecutionContext = createContext<ReturnType<typeof useExecution>['state'] | null>(
  null,
);

export function useExecution() {
  const [connected, setConnected] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [view, setView] = useState<View>();
  const [scope, setScope] = useState<OperationScope | BackupAction>();
  const [notice, setNotice] = useState('');
  const preview = useMutation({
    mutationFn: (command: Action) => request<Review>('/preview', command),
    onMutate: () => setNotice(''),
    retry: false,
    networkMode: 'always',
  });
  const [start, setStart] = useState<Submission>();

  function invalidate(message: string) {
    // Reset detaches the observer from any preview still in flight.
    preview.reset();
    setNotice(message);
  }
  function snapshot(next: Job | null) {
    setConnected(true);
    setJob(next);
    if (next?.status === 'running') setView((current) => current && 'latest');
    // A matching snapshot can arrive before the POST response, even for a finished job.
    setStart((current) =>
      current?.status === 'accepted' || current?.id === next?.id ? undefined : current,
    );
  }

  const expire = useEffectEvent(() => invalidate(expiredNotice));
  const review = preview.data;
  useEffect(() => {
    if (!review) return;
    const checkExpiry = () => {
      if (Date.now() >= review.expires) expire();
    };
    const timer = window.setTimeout(checkExpiry, review.expires - Date.now());
    document.addEventListener('visibilitychange', checkExpiry);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', checkExpiry);
    };
  }, [review]);

  function disconnect() {
    setConnected(false);
    invalidate('连接曾中断，配置可能已变化，请重新预览。');
  }

  function receive(update: Update) {
    if ('changed' in update) {
      invalidate('声明或 SSH 配置已变化，请重新预览。');
    } else if ('job' in update) {
      snapshot(update.job);
    } else {
      setJob((previous) =>
        previous?.status === 'running'
          ? { ...previous, events: [...previous.events, update.entry].slice(-logLimit) }
          : previous,
      );
    }
  }

  function newOperation(initial?: OperationScope | BackupAction) {
    setScope(initial);
    preview.reset();
    setStart(undefined);
    setNotice('');
    setView('new');
  }
  function submit(id: string, sshPassword?: SshPassword) {
    if (!review || review.id !== id) return;
    if (Date.now() >= review.expires) {
      invalidate(expiredNotice);
      return;
    }
    setView('latest');
    const pending: Submission = { id, status: 'pending' };
    setStart(pending);
    function settle(result: Submission) {
      setStart((current) => (current === pending ? result : current));
    }
    // Send once, outside the mutation cache: even settled mutations retain their variables.
    void request('/run', sshPassword ? { id, sshPassword } : { id }).then(
      () => settle({ id, status: 'accepted' }),
      (error: Error) => settle({ id, status: 'failed', error: error.message }),
    );
  }
  const submitting = !!start && start.status !== 'failed' && job?.id !== start.id;
  const busy = job?.status === 'running' || submitting;
  return {
    state: {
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
    },
    receive,
    disconnect,
  };
}
