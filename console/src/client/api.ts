export async function request<T>(
  path: string,
  body?: object | string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'X-InfraHub': 'console', 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal,
  });
  const result = await response.json().catch(() => {
    // JSON parser errors can include private configuration values.
    throw new Error('无法读取控制台响应。');
  });
  if (!response.ok) throw new Error(result.error ?? '请求被拒绝。', { cause: response.status });
  return result;
}
