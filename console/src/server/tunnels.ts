import { openManagementTunnel, type Instance } from '@infrahub/infra';
import { Hono } from 'hono';
import { inputIdentity } from './inputs.ts';

type Tunnel = Awaited<ReturnType<typeof openManagementTunnel>>;
type Session = {
  instance: Instance;
  inputs: string;
  controller: AbortController;
  tunnel?: Tunnel;
  closing: boolean;
  closed: Promise<void>;
  expires: number;
};

function valid(value: unknown): value is Instance {
  return (
    !!value &&
    typeof value === 'object' &&
    'service' in value &&
    typeof value.service === 'string' &&
    'target' in value &&
    typeof value.target === 'string' &&
    Object.keys(value).length === 2
  );
}

export function tunnels(config: string) {
  const api = new Hono();
  const sessions = new Map<string, Session>();
  let timer: NodeJS.Timeout | undefined;
  let shuttingDown = false;

  function forget(key: string, session: Session) {
    if (sessions.get(key) !== session) return;
    sessions.delete(key);
    if (!sessions.size) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function close(session: Session) {
    if (!session.closing) {
      session.closing = true;
      if (session.tunnel) session.tunnel.close();
      else session.controller.abort();
    }
    return session.closed;
  }

  async function closeAll() {
    shuttingDown = true;
    await Promise.all([...sessions.values()].map(close));
  }

  // Compare against the opening snapshot: watchFile can miss a change before its first poll.
  function prune() {
    try {
      const inputs = inputIdentity(config);
      for (const session of sessions.values()) {
        if (inputs !== session.inputs || Date.now() >= session.expires) void close(session);
      }
    } catch {
      for (const session of sessions.values()) void close(session);
    }
  }

  async function connect(key: string, instance: Instance): Promise<Tunnel> {
    if (shuttingDown) throw new Error('Shutting down');
    prune();
    const inputs = inputIdentity(config);
    const current = sessions.get(key);
    if (current) {
      if (current.closing || current.inputs !== inputs) {
        await close(current);
        return connect(key, instance);
      }
      if (!current.tunnel) throw new Error('Already connecting');
      return current.tunnel;
    }
    const controller = new AbortController();
    const opening = openManagementTunnel(instance, config, controller.signal);
    const finished = () => forget(key, session);
    timer ??= setInterval(prune, 500).unref();
    const session: Session = {
      instance,
      inputs,
      controller,
      closing: false,
      closed: opening.then((tunnel) => tunnel.closed).then(finished, finished),
      expires: Date.now() + 30 * 60_000,
    };
    sessions.set(key, session);
    try {
      const tunnel = await opening;
      session.tunnel = tunnel;
      if (session.closing) {
        tunnel.close();
        throw new Error('Cancelled');
      }
      if (inputIdentity(config) !== inputs) throw new Error('Configuration changed');
      return tunnel;
    } catch (error) {
      await close(session);
      throw error;
    }
  }

  api.get('/tunnels', (c) =>
    c.json(
      [...sessions.values()].flatMap(({ instance, tunnel, closing }) =>
        tunnel && !closing ? [{ ...instance, url: tunnel.url }] : [],
      ),
    ),
  );
  api.post('/tunnels/:action{open|close}', async (c) => {
    const instance: unknown = await c.req.json().catch(() => null);
    if (!valid(instance)) return c.json({ error: '请选择已绑定的实例。' }, 400);
    const key = JSON.stringify([instance.service, instance.target]);
    if (c.req.param('action') === 'close') {
      const session = sessions.get(key);
      if (session) await close(session);
      return c.json({ ok: true });
    }
    try {
      const { url } = await connect(key, instance);
      return c.json({ url });
    } catch {
      return c.json({ error: '无法建立隧道，请核对管理入口、SSH 密钥和主机指纹。' }, 422);
    }
  });
  return { api, closeAll };
}
