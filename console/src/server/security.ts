import type { MiddlewareHandler } from 'hono';

export function localAccess(port: number): MiddlewareHandler {
  const hosts = new Set(
    ['localhost', '127.0.0.1'].map((name) => new URL(`http://${name}:${port}`).host),
  );
  return async (c, next) => {
    // Loopback alone doesn't prevent a browser from making requests on behalf of another origin.
    const host = c.req.header('Host');
    const origin = c.req.header('Origin');
    if (!host || !hosts.has(host) || (origin !== undefined && origin !== `http://${host}`))
      return c.body(null, 403);
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
    c.header('Cache-Control', 'no-store');
    return next();
  };
}

export const apiAccess: MiddlewareHandler = async (c, next) => {
  const { method, path } = c.req;
  if (method === 'POST' && !c.req.header('Origin')) return c.body(null, 403);
  if (path === '/api/events') {
    // EventSource cannot set X-InfraHub. Hono also dispatches HEAD to the GET handler.
    if ((method === 'GET' || method === 'HEAD') && c.req.header('Sec-Fetch-Site') !== 'same-origin')
      return c.body(null, 403);
  } else if (c.req.header('X-InfraHub') !== 'console') return c.body(null, 403);
  return next();
};
