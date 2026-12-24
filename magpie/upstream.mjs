const encoder = new TextEncoder();

// Some relays try to parse the compressed bytes as JSON and return 400 instead of 415.
async function rejectedEncoding(response) {
  if (response.status === 415) return true;
  if (response.status !== 400 || !response.body ||
      response.headers.get('content-type')?.includes('text/event-stream')) return false;
  const reader = response.clone().body.getReader();
  try {
    const decoder = new TextDecoder();
    let text = '';
    while (text.length <= 8192) {
      const { value, done } = await reader.read();
      if (done) {
        const body = JSON.parse(text + decoder.decode());
        const message = body?.error?.message ?? body?.message;
        return typeof message === 'string' && /^(?:invalid request:\s*)*invalid JSON request body(?:\s*\(request id:[^)]*\))?\s*$/i.test(message.trim());
      }
      if (value.byteLength > 8192) return false;
      text += decoder.decode(value, { stream: true });
    }
    return false;
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function createUpstreamFetch({ responsesURL, enabled, fetcher, compress, onPlainSuccess, minBytes = 1024 }) {
  const endpoint = new URL(responsesURL);
  return async function upstreamFetch(url, request) {
    const target = new URL(url);
    if (!enabled() || request.method !== 'POST' || target.origin !== endpoint.origin || target.pathname !== endpoint.pathname) {
      return fetcher(url, request);
    }

    const headers = new Headers(request.headers);
    const mediaType = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    const encoding = headers.get('content-encoding')?.trim().toLowerCase();
    if (mediaType !== 'application/json' || (encoding && encoding !== 'identity')) {
      return fetcher(url, request);
    }
    const body = typeof request.body === 'string' ? encoder.encode(request.body) : request.body;
    if (!ArrayBuffer.isView(body) || !body.byteLength || body.byteLength < minBytes) return fetcher(url, request);

    let compressed;
    try {
      compressed = await compress(body);
    } catch (error) {
      request.signal?.throwIfAborted();
      if (error?.name === 'AbortError') throw error;
      return fetcher(url, request);
    }
    request.signal?.throwIfAborted();
    if (!compressed || compressed.byteLength >= body.byteLength) {
      return fetcher(url, request);
    }
    headers.delete('content-length');
    headers.set('content-encoding', 'zstd');
    const response = await fetcher(url, { ...request, body: compressed, headers });
    if (!await rejectedEncoding(response)) return response;

    const plainHeaders = new Headers(headers);
    plainHeaders.delete('content-encoding');
    // The first response is unused and may itself be streaming.
    void response.body?.cancel().catch(() => {});
    request.signal?.throwIfAborted();
    const plain = await fetcher(url, { ...request, headers: plainHeaders });
    if (plain.ok) onPlainSuccess?.(response.status);
    return plain;
  };
}
