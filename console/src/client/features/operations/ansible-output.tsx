import { ChevronDown } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { outputLimit, outputTail } from '../../../shared/operations.ts';

type Output = {
  text: string;
  truncated: boolean;
  status: 'reading' | 'done' | 'error';
};

const emptyOutput: Output = { text: '', truncated: false, status: 'reading' };

export function AnsibleOutput({ jobId, failed }: { jobId: string; failed: boolean }) {
  const [output, setOutput] = useState<Output>();
  const open = !!output;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void readOutput(jobId, controller.signal, setOutput);
    return () => controller.abort();
  }, [jobId, open]);

  return (
    <section className={`rounded-lg border ${failed ? 'border-red-500/40 bg-red-500/5' : ''}`}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOutput(open ? undefined : emptyOutput)}
        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-muted"
      >
        <span>
          <span className="font-semibold">详细日志</span>
          {failed && !open && <span className="ml-2 text-xs">展开排查失败原因</span>}
          <span className="block text-xs text-secondary">Ansible 原始输出可能含敏感信息</span>
        </span>
        <ChevronDown className={`ml-auto size-4 shrink-0 ${open ? 'rotate-180' : ''}`} />
      </button>
      {output && <OutputLog output={output} />}
    </section>
  );
}

async function readOutput(jobId: string, signal: AbortSignal, update: (output: Output) => void) {
  let text = '';
  let truncated = false;
  try {
    const response = await fetch(`/api/output/${jobId}`, {
      headers: { 'X-InfraHub': 'console' },
      signal,
    });
    if (response.status !== 200 || !response.body) throw new Error('无法读取日志');
    truncated = response.headers.get('X-InfraHub-Truncated') === '1';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      if (signal.aborted) return;
      const next = text + chunk;
      truncated ||= next.length > outputLimit;
      text = outputTail(next);
      update({ text, truncated, status: 'reading' });
    }
    if (!signal.aborted) update({ text, truncated, status: 'done' });
  } catch {
    if (!signal.aborted) update({ text, truncated, status: 'error' });
  }
}

function OutputLog({ output }: { output: Output }) {
  const log = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const node = log.current;
    if (node && following.current) node.scrollTop = node.scrollHeight;
  }, [output.text]);

  return (
    <div className="space-y-2 p-2 text-xs">
      {output.truncated && <p className="text-secondary">日志已截断，仅显示最近的输出。</p>}
      {output.status === 'error' && <p role="alert">日志读取失败，请收起后重新展开。</p>}
      {(output.text || output.status !== 'error') && (
        <pre
          ref={log}
          aria-label="Ansible 原始输出"
          tabIndex={0}
          onScroll={({ currentTarget: node }) => {
            following.current = node.scrollHeight - node.clientHeight - node.scrollTop < 8;
          }}
          className="max-h-[45dvh] overflow-auto rounded-md bg-slate-950 p-3 font-mono leading-5 whitespace-pre-wrap text-slate-100 focus-visible:outline-accent"
        >
          {output.text ||
            (output.status === 'reading' ? '等待 Ansible 输出…' : '暂无 Ansible 输出')}
        </pre>
      )}
    </div>
  );
}
