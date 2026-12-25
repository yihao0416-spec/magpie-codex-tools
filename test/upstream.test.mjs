import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { createRelayHandler, extractContextBreakdown, relayController } from '../magpie/relay.mjs';
import { createUpstreamFetch } from '../magpie/upstream.mjs';

const responsesURL = 'https://relay.example/v1/responses';
const json = '{"model":"test","input":"中文"}';
const request = { method: 'POST', body: json, headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(json) } };

function transport(statuses, enabled = () => true, minBytes = 0) {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    return new Response('fixture', { status: statuses[calls.length - 1] });
  };
  return { calls, send: createUpstreamFetch({ responsesURL, enabled, fetcher, compress: zstdCompressSync, minBytes }) };
}

const largeJson = JSON.stringify({ model: 'test', input: '中文测试内容'.repeat(260) });
const largeRequest = {
  method: 'POST',
  body: largeJson,
  headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(largeJson) },
};

test('compresses the final body without reserializing its JSON or changing the response', async () => {
  const { send, calls } = transport([200]);
  const result = await send(responsesURL + '?beta=true', largeRequest);
  assert.equal(result.status, 200);
  assert.equal(await result.text(), 'fixture');
  assert.equal(calls.length, 1);
  const out = calls[0].options;
  assert.equal(out.headers.get('content-encoding'), 'zstd');
  assert.equal(out.headers.get('content-length'), null);
  assert.equal(zstdDecompressSync(out.body).toString(), largeJson);
});

test('skips compression for small payloads below minBytes and non-shrinking outputs', async () => {
  const small = transport([200], () => true, 1024);
  await small.send(responsesURL, request);
  assert.equal(small.calls[0].options.headers['content-encoding'], undefined);
  assert.equal(small.calls[0].options.body, json);

  const calls = [];
  const send = createUpstreamFetch({
    responsesURL,
    enabled: () => true,
    minBytes: 0,
    compress: bytes => new Uint8Array(bytes.byteLength + 10),
    fetcher: async (url, options) => { calls.push(options); return new Response('ok'); },
  });
  await send(responsesURL, request);
  assert.equal(calls[0].headers['content-encoding'], undefined);
  assert.equal(calls[0].body, json);
});

test('415 gets exactly one uncompressed retry and preserves the second response', async () => {
  const { send, calls } = transport([415, 415]);
  const result = await send(responsesURL, largeRequest);
  assert.equal(result.status, 415);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers.get('content-encoding'), 'zstd');
  assert.equal(calls[1].options.headers.get('content-encoding'), null);
  assert.equal(calls[1].options.body, largeJson);
});

test('ordinary model errors are returned without replaying the request', async () => {
  for (const status of [400, 401, 429, 503]) {
    const { send, calls } = transport([status]);
    assert.equal((await send(responsesURL, request)).status, status);
    assert.equal(calls.length, 1);
  }
});

test('disabled, already encoded and alternate endpoints are passed through', async () => {
  const { send, calls } = transport([200, 200, 200]);
  const encoded = { ...request, headers: { ...request.headers, 'content-encoding': 'gzip' } };
  await send(responsesURL + '/compact', request);
  await send('https://other.example/v1/responses', request);
  await send(responsesURL, encoded);
  assert.deepEqual(calls.map(({ options }) => options), [request, request, encoded]);

  const disabled = transport([200], () => false);
  const disabledResult = await disabled.send(responsesURL, request);
  assert.equal(disabledResult.status, 200);
  assert.equal(disabled.calls.length, 1);
  assert.equal(disabled.calls[0].url, responsesURL);
  assert.equal(disabled.calls[0].options.body, json);
  assert.equal(disabled.calls[0].options.headers['content-encoding'], undefined);
});

test('local relay limits upstream destinations and carries streamed replies and measurements', async () => {
  const reports = [];
  const handle = createRelayHandler({
    targets: new Map([['cccccc', 'https://relay.example/v1']]),
    enabled: () => true, report: row => reports.push(row), compress: zstdCompressSync,
    async fetcher(url, options) {
      assert.equal(url, responsesURL + '?beta=true');
      assert.equal(options.headers.has('host'), false);
      assert.equal(options.headers.get('content-encoding'), 'zstd');
      assert.equal(zstdDecompressSync(options.body).toString(), largeJson);
      return new Response('data: result\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const base = 'http://127.0.0.1:43178';
  const result = await handle(new Request(base + '/cccccc/v1/responses?beta=true', largeRequest));
  assert.equal(result.headers.get('content-type'), 'text/event-stream');
  assert.equal(await result.text(), 'data: result\n\n');
  assert.equal(reports[0].original, Buffer.byteLength(largeJson));
  assert.equal(reports[0].encoding, 'zstd');
  assert.equal((await handle(new Request(base + '/other/v1/responses', largeRequest))).status, 404);
  assert.equal((await handle(new Request(base + '/cccccc/v1/responses', { headers: { origin: 'null' } }))).status, 404);
});

test('a confirmed JSON decoding failure falls back for that relay only', async () => {
  const calls = [];
  const handle = createRelayHandler({
    targets: new Map([['naapi', 'https://na.example/v1'], ['cccccc', 'https://c.example/v1']]),
    enabled: () => true, report: () => {}, compress: zstdCompressSync,
    async fetcher(url, options) {
      calls.push([new URL(url).hostname, options.headers.get('content-encoding')]);
      if (calls.length === 1) {
        return Response.json({ error: { message: 'Invalid request: invalid JSON request body (request id: sample)' } }, { status: 400 });
      }
      if (calls.length === 2) assert.equal(Buffer.from(options.body).toString(), largeJson);
      return new Response('ok');
    },
  });
  for (const id of ['naapi', 'naapi', 'cccccc']) {
    const reply = await handle(new Request('http://127.0.0.1:43178/' + id + '/v1/responses', largeRequest));
    assert.equal(await reply.text(), 'ok');
  }
  assert.deepEqual(calls, [['na.example', 'zstd'], ['na.example', null], ['na.example', null], ['c.example', 'zstd']]);
});

test('an unrelated 400 remains readable and does not retry or disable compression', async () => {
  const send = createUpstreamFetch({ responsesURL, enabled: () => true, compress: zstdCompressSync, minBytes: 0,
    fetcher: async (_, options) => {
      assert.equal(options.headers.get('content-encoding'), 'zstd');
      return Response.json({ error: { message: 'invalid model' } }, { status: 400 });
    },
  });
  assert.equal((await (await send(responsesURL, largeRequest)).json()).error.message, 'invalid model');
});

test('hyphenated provider IDs route through createRelayHandler with independent enabled checks', async () => {
  const seen = [];
  const enabledSet = new Set(['my-relay']);
  const handle = createRelayHandler({
    targets: new Map([['my-relay', 'https://a.example/v1'], ['other-relay', 'https://b.example/v1']]),
    enabled: id => enabledSet.has(id),
    report: () => {},
    compress: zstdCompressSync,
    async fetcher(url, options) {
      seen.push([new URL(url).hostname, options.headers.get('content-encoding')]);
      return new Response('ok');
    },
  });
  const base = 'http://127.0.0.1:43178';
  await handle(new Request(base + '/my-relay/v1/responses', largeRequest));
  await handle(new Request(base + '/other-relay/v1/responses', largeRequest));
  assert.deepEqual(seen, [['a.example', 'zstd'], ['b.example', null]]);
});

test('createRelayHandler tracks in-flight activity lifecycle for concurrent responses', async () => {
  const events = [];
  const breakdowns = [];
  const activeIds = new Set();
  const maxConcurrent = { value: 0 };
  const bodyA = JSON.stringify({ prompt_cache_key: 'thread-a-0001', model: 'cccccc/gpt-6-luna', input: 'hi a' });
  const bodyB = JSON.stringify({ prompt_cache_key: 'thread-b-0002', model: 'codex666ai/gpt-6.3-astra', input: 'hi b' });

  const handle = createRelayHandler({
    targets: new Map([['cccccc', 'https://a.example/v1']]),
    enabled: () => false,
    report: () => {},
    compress: zstdCompressSync,
    onBreakdown(_id, payload) {
      breakdowns.push(payload);
    },
    onActivity(type, payload) {
      events.push({ type, sessionId: payload.sessionId, model: payload.model, status: payload.status, totalTokens: payload.totalTokens, outputTokens: payload.outputTokens });
      if (type === 'start') {
        activeIds.add(payload.id);
        maxConcurrent.value = Math.max(maxConcurrent.value, activeIds.size);
      } else if (type === 'end') {
        activeIds.delete(payload.id);
      }
    },
    async fetcher() {
      const sse = [
        'data: {"type":"response.created","response":{"model":"cccccc/gpt-6-luna"}}\n\n',
        'data: {"type":"response.output_text.delta","delta":"hello world"}\n\n',
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":500,"output_tokens":42,"total_tokens":542}}}\n\n',
      ];
      const stream = new ReadableStream({
        async start(controller) {
          for (const chunk of sse) {
            await new Promise(r => setTimeout(r, 8));
            controller.enqueue(new TextEncoder().encode(chunk));
          }
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  });

  const makeReq = body => new Request('http://127.0.0.1:43178/cccccc/v1/responses', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json' },
  });
  const [resA, resB] = await Promise.all([handle(makeReq(bodyA)), handle(makeReq(bodyB))]);
  assert.equal(activeIds.size, 2);
  const [textA, textB] = await Promise.all([resA.text(), resB.text()]);
  assert.ok(textA.includes('response.completed'));
  assert.ok(textB.includes('response.completed'));
  assert.equal(activeIds.size, 0);
  assert.equal(maxConcurrent.value, 2);
  assert.deepEqual(events.filter(e => e.type === 'start').map(e => e.model), ['gpt-6-luna', 'gpt-6.3-astra']);
  assert.deepEqual(events.filter(e => e.type === 'start').map(e => e.sessionId), ['thread-a-0001', 'thread-b-0002']);
  assert.deepEqual(events.filter(e => e.type === 'end').map(e => e.sessionId), ['thread-a-0001', 'thread-b-0002']);
  assert.deepEqual(breakdowns.map(b => b.sessionId), ['thread-a-0001', 'thread-b-0002']);
  assert.equal(events.filter(e => e.type === 'headers').length, 2);
  assert.ok(events.some(e => e.type === 'progress' && e.totalTokens === 542));
  assert.deepEqual(events.filter(e => e.type === 'end').map(e => e.totalTokens), [542, 542]);
  assert.deepEqual(events.filter(e => e.type === 'end').map(e => e.outputTokens), [42, 42]);
});

test('extractContextBreakdown measures instructions, tools, and input bytes accurately', () => {
  const payload = JSON.stringify({
    model: 'gpt-6.2-sol',
    instructions: 'system prompt here',
    tools: [{ type: 'function', name: 'exec' }],
    input: [
      { role: 'developer', content: 'dev rule' },
      { role: 'user', content: 'hello world' },
    ],
  });
  const res = extractContextBreakdown(Buffer.from(payload));
  assert.ok(res);
  assert.ok(res.instructionsBytes > Buffer.byteLength('system prompt here'));
  assert.ok(res.toolsBytes > 10);
  assert.ok(res.inputBytes > 10);
});

test('relayController auto-bypasses on mid-stream error and re-attaches when probe recovers', async () => {
  const routes = [{ id: 'codex666ai', name: 'codex666ai', base: 'https://c.example/v1', attached: false, supported: true, reason: '' }];
  let serverFetch;
  let stopCount = 0;
  let probeOk = false;
  let clock = 1_000_000;
  const ctrl = relayController('unused', {
    deps: {
      now: () => clock,
      cooldownsMs: [60_000, 120_000],
      probeIntervalMs: 60_000,
      read: async () => structuredClone(routes),
      update: async (route, on) => { routes.find(r => r.id === route.id).attached = on; },
      serve: fn => { serverFetch = fn; return { stop() { stopCount += 1; } }; },
      probe: async () => probeOk,
      compress: zstdCompressSync,
      fetcher: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: chunk1\n\n'));
          setTimeout(() => controller.error(new Error('reset by peer')), 5);
        },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    },
  });

  await ctrl.apply(['codex666ai']);
  assert.equal(routes[0].attached, true);

  const res = await serverFetch(new Request('http://127.0.0.1:43178/codex666ai/v1/responses', largeRequest));
  await assert.rejects(() => res.text());
  await new Promise(r => setTimeout(r, 20));

  let st = await ctrl.status();
  assert.equal(st.routes[0].enabled, true);
  assert.equal(st.routes[0].attached, false);
  assert.equal(st.summary.bypassedCount, 1);
  assert.ok(st.routes[0].bypassed?.reason);

  // Unhealthy probe keeps route bypassed and backs off cooldown.
  const firstProbeAt = st.routes[0].bypassed.nextProbeAt;
  clock += 60_000;
  await ctrl.probeNow();
  st = await ctrl.status();
  assert.equal(st.routes[0].attached, false);
  assert.ok(st.routes[0].bypassed.nextProbeAt > firstProbeAt);

  // Healthy probe automatically re-attaches back to local relay.
  probeOk = true;
  await ctrl.probeNow();
  st = await ctrl.status();
  assert.equal(st.routes[0].attached, true);
  assert.equal(st.routes[0].bypassed, null);
  assert.equal(st.summary.bypassedCount, 0);

  ctrl.drain();
  assert.equal(stopCount, 1);
});

test('relayController bypasses after 2 consecutive connect failures and ignores client aborts', async () => {
  const routes = [{ id: 'codex666ai', name: 'codex666ai', base: 'https://c.example/v1', attached: false, supported: true, reason: '' }];
  let serverFetch;
  const ctrl = relayController('unused', {
    deps: {
      cooldownsMs: [60_000],
      probeIntervalMs: 60_000,
      read: async () => structuredClone(routes),
      update: async (route, on) => { routes.find(r => r.id === route.id).attached = on; },
      serve: fn => { serverFetch = fn; return { stop() {} }; },
      probe: async () => true,
      compress: zstdCompressSync,
      fetcher: async (_url, opts) => {
        if (opts.signal?.aborted) throw new Error('aborted');
        throw new Error('ECONNRESET');
      },
    },
  });

  await ctrl.apply(['codex666ai']);

  // Client abort must NOT count toward bypass.
  const ac = new AbortController();
  ac.abort();
  await serverFetch(new Request('http://127.0.0.1:43178/codex666ai/v1/responses', { ...largeRequest, signal: ac.signal }));
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await ctrl.status()).routes[0].attached, true);

  // 1st real connect failure must NOT bypass yet.
  const r1 = await serverFetch(new Request('http://127.0.0.1:43178/codex666ai/v1/responses', largeRequest));
  assert.equal(r1.status, 502);
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await ctrl.status()).routes[0].attached, true);

  // 2nd real connect failure triggers automatic direct bypass.
  const r2 = await serverFetch(new Request('http://127.0.0.1:43178/codex666ai/v1/responses', largeRequest));
  assert.equal(r2.status, 502);
  await new Promise(r => setTimeout(r, 15));
  const st = await ctrl.status();
  assert.equal(st.routes[0].attached, false);
  assert.ok(st.routes[0].bypassed);
  ctrl.drain();
});

test('relayController persists compression stats across restarts and supports sticky rebind', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'magpie-relay-stats-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statsFile = path.join(dir, 'plugin-data', 'relay-stats.json');

  const routes = [
    { id: 'codex666ai', name: 'codex666ai', base: 'https://c.example/v1', attached: true, supported: true, reason: '' },
    { id: 'cccccc', name: 'cccccc', base: 'https://d.example/v1', attached: false, supported: true, reason: '' },
  ];
  const rebound = [];
  let serverFetch;

  const makeCtrl = () => relayController(dir, {
    deps: {
      statsFile,
      read: async () => structuredClone(routes),
      update: async (route, on) => { routes.find(r => r.id === route.id).attached = on; },
      rebind: async route => { rebound.push(route.id); },
      serve: fn => { serverFetch = fn; return { stop() {} }; },
      compress: zstdCompressSync,
      fetcher: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    },
  });

  const c1 = makeCtrl();
  // Startup restore with rebind:true resets already-attached routes and skips unattached ones (which go through update).
  await c1.apply(['codex666ai', 'cccccc'], { rebind: true });
  assert.deepEqual(rebound, ['codex666ai']);
  assert.equal(routes[1].attached, true);

  const res = await serverFetch(new Request('http://127.0.0.1:43178/codex666ai/v1/responses', largeRequest));
  assert.equal(res.status, 200);
  await res.text();

  rebound.length = 0;
  await c1.rebind(['codex666ai']);
  assert.deepEqual(rebound, ['codex666ai']);

  // Flush persisted stats via drain(), then verify a fresh controller reloads them.
  c1.drain();
  assert.equal(existsSync(statsFile), true);
  const disk = JSON.parse(await readFile(statsFile, 'utf8'));
  assert.equal(disk.statsByRoute.codex666ai.compressed, 1);

  const c2 = makeCtrl();
  const st2 = await c2.status();
  assert.equal(st2.summary.compressed, 1);
  assert.ok(st2.summary.savedBytes > 0);
  assert.equal(st2.routes.find(r => r.id === 'codex666ai').last.encoding, 'zstd');

  await c2.resetStats();
  const st3 = await c2.status();
  assert.equal(st3.summary.compressed, 0);
  assert.equal(st3.summary.savedBytes, 0);
  assert.equal(st3.last, null);
  c2.drain();
});

test('relayController tolerateUnsupported activates valid routes and default rebind does detach then reattach', async () => {
  const routes = [
    { id: 'codex666ai', name: 'codex666ai', base: 'https://c.example/v1', attached: true, supported: true, reason: '' },
    { id: 'broken', name: 'broken', base: '', attached: true, supported: false, reason: '仅支持 HTTPS /v1 接口' },
  ];
  const ops = [];
  const ctrl = relayController('unused', {
    deps: {
      statsFile: null,
      read: async () => structuredClone(routes),
      update: async (route, on) => {
        ops.push([route.id, on]);
        routes.find(r => r.id === route.id).attached = on;
      },
      serve: () => ({ stop() {} }),
      compress: zstdCompressSync,
    },
  });

  const enabled = await ctrl.apply(['codex666ai', 'broken'], { tolerateUnsupported: true });
  assert.deepEqual(enabled, ['codex666ai']);
  assert.equal((await ctrl.status()).summary.enabledCount, 1);

  await ctrl.rebind(['codex666ai']);
  assert.deepEqual(ops, [['codex666ai', false], ['codex666ai', true]]);
  assert.equal(routes[0].attached, true);
  ctrl.drain();
});
