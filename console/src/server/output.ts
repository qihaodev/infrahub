import { outputTail } from '../shared/operations.ts';

// Keep the filter separate from the retained log: the job must not keep the password alive.
export function filterOutput(append: (text: string) => void, password?: string) {
  // A warning on stderr may arrive between two halves of a secret on stdout.
  const pending = { stdout: '', stderr: '' };
  const secrets = password ? [...new Set([JSON.stringify(password).slice(1, -1), password])] : [];

  function scan(text: string, mode: 'chunk' | 'final') {
    let output = '';
    let start = 0;
    let i = 0;
    while (i < text.length) {
      // A complete raw password can still be the prefix of its longer JSON form.
      const remaining = text.length - i;
      const match = secrets.find((secret) =>
        secret.length <= remaining
          ? text.startsWith(secret, i)
          : mode === 'chunk' && secret.startsWith(text.slice(i)),
      );
      if (!match) {
        i++;
        continue;
      }
      if (match.length > remaining) break;
      output += text.slice(start, i) + '[已隐藏]';
      i += match.length;
      start = i;
    }
    return { output: output + text.slice(start, i), rest: text.slice(i) };
  }

  function redact(text: string) {
    return password ? scan(text, 'final').output : text;
  }

  return {
    redact,
    write(chunk: string, source: 'stdout' | 'stderr') {
      if (!password) return append(chunk);
      const { output, rest } = scan(pending[source] + chunk, 'chunk');
      pending[source] = rest;
      append(output);
    },
    flush() {
      append(redact(pending.stdout) + redact(pending.stderr));
      pending.stdout = '';
      pending.stderr = '';
    },
  };
}

// Slow readers share the same bounded tail instead of queueing a copy of each chunk.
export function createOutput() {
  const waiting = new Set<() => void>();
  let text = '';
  let length = 0;
  let closed = false;

  function notify() {
    for (const send of waiting) send();
    waiting.clear();
  }

  return {
    append(chunk: string) {
      if (!chunk || closed) return;
      text = outputTail(text + chunk);
      length += chunk.length;
      notify();
    },
    close() {
      closed = true;
      notify();
    },
    get truncated() {
      return length > text.length;
    },
    stream() {
      const encoder = new TextEncoder();
      let position = 0;
      let resume: (() => void) | undefined;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!closed && position === length) {
            await new Promise<void>((resolve) => {
              resume = resolve;
              waiting.add(resolve);
            });
            if (!resume) return;
            resume = undefined;
          }
          if (position < length) {
            const unread = length - position;
            controller.enqueue(encoder.encode(text.slice(-unread)));
            position = length;
          }
          if (closed) controller.close();
        },
        cancel() {
          if (!resume) return;
          waiting.delete(resume);
          resume();
          resume = undefined;
        },
      });
    },
  };
}
