import { randomUUID } from 'node:crypto';
import { readFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { VALID_PROVIDER_ID } from './config.mjs';
import { extractModelFromBody, extractSessionIdFromBody, parseSseChunk, shortModelName } from './activity.mjs';
import { createUpstreamFetch } from './upstream.mjs';

const execute = promisify(execFile);
export const relayPort = 43178;
const LEGACY_IDS = ['codex666ai', 'cccccc', 'naapi'];
const localBase = id => 'http://127.0.0.1:' + relayPort + '/' + id + '/v1';

function normalizeBase(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\/+$/, '');
}

function baseIssue(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return '仅支持 HTTPS /v1 接口';
  }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.hostname.endsWith('.localhost');
  if (url.protocol === 'http:' && loopback) return '本地地址无需压缩';
  if (url.protocol !== 'https:' || loopback || url.username || url.password || url.search || url.hash ||
      !url.pathname.endsWith('/v1')) {
    return '仅支持 HTTPS /v1 接口';
  }
  return '';
}

function routeReason(p, base, attached, addresses) {
  const issue = baseIssue(base);
  if (issue) return issue;
  if (p.baseAPI && p.baseAPI !== 'responses') return '当前接口类型不是 Responses';
  if (p.proxy || p.accountProxies) return '已配置独立代理';
  if (p.clientCert || p.serverCA || p.resolve) return '已配置自定义网络或证书';
  if (p.socket && p.socket !== 'off') return '已启用 WebSocket';
  if (addresses.length !== (attached ? 1 : 0)) return '已配置手动备用地址';
  return '';
}

// The original base doubles as Magpie's connection fallback and durable undo record.
// Discover all Responses-capable providers without touching keys or account data.
export async function readRoutes(directory) {
  const data = JSON.parse(await readFile(path.join(directory, 'providers.json'), 'utf8'));
  const providers = Array.isArray(data?.providers) ? data.providers : [];
  const order = Array.isArray(data?.order) ? data.order : [];
  const orderIndex = new Map(order.map((id, index) => [id, index]));

  const routes = [];
  for (const p of providers) {
    if (!p || typeof p.id !== 'string' || !VALID_PROVIDER_ID.test(p.id)) continue;
    if (typeof p.responses !== 'string' || !p.responses.trim()) continue;
    const local = localBase(p.id);
    const attached = p.responses === local;
    if (p.hidden === true && !attached) continue;
    const addresses = Array.isArray(p.addresses) ? p.addresses : [];
    const base = normalizeBase(attached ? addresses[0] : p.responses);
    const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : p.id;
    const reason = routeReason(p, base, attached, addresses);
    routes.push({ id: p.id, name, local, base, attached, supported: reason === '', reason });
  }

  routes.sort((a, b) => {
    const ai = orderIndex.has(a.id) ? orderIndex.get(a.id) : Number.MAX_SAFE_INTEGER;
    const bi = orderIndex.has(b.id) ? orderIndex.get(b.id) : Number.MAX_SAFE_INTEGER;
    return ai - bi;
  });
  return routes;
}

function magpieCommand() {
  const exe = process.env.MAGPIE_EXE;
  const consoleExe = exe && path.join(path.dirname(exe), 'magpie.com');
  return consoleExe && existsSync(consoleExe) ? consoleExe : (exe || 'magpie');
}

async function setEndpoint(route, attach) {
  const command = magpieCommand();
  const target = attach ? route.local : route.base;
  try {
    await execute(command, ['provider', 'set', route.id, 'responses=' + target,
      'addresses=' + (attach ? route.base : '')], { windowsHide: true, timeout: 20000 });
  } catch { throw new Error(route.id + ' 的地址设置失败，请检查 Magpie 命令行。'); }
}

export async function switchRoutes(read, target, update = setEndpoint) {
  const routes = await read();
  const isBoolean = typeof target === 'boolean';
  const desired = isBoolean
    ? new Set(target ? routes.map(r => r.id) : [])
    : new Set(target);

  if (isBoolean) {
    if (target && !routes.length) throw new Error('没有找到已配置的中转站。');
    const blocked = routes.find(r => (target || r.attached) && !r.supported);
    if (blocked) throw new Error(blocked.id + ' 的地址、代理或备用线路需要单独处理。');
  } else {
    for (const id of desired) {
      const route = routes.find(r => r.id === id);
      if (!route) throw new Error('未找到供应商 ' + id + '。');
      if (!route.supported) {
        throw new Error(route.name + ' 无法开启压缩：' + (route.reason || '当前配置不支持。'));
      }
    }
    const blockedAttached = routes.find(r => r.attached && !desired.has(r.id) && !r.supported);
    if (blockedAttached) {
      throw new Error(blockedAttached.name + ' 的地址、代理或备用线路需要单独处理。');
    }
  }

  const changes = routes.filter(r => r.attached !== desired.has(r.id));
  const touched = [];
  try {
    for (const route of changes) {
      const want = desired.has(route.id);
      const current = (await read()).find(r => r.id === route.id);
      if (!current?.supported || current.base !== route.base || current.attached !== route.attached) {
        throw new Error(route.id + ' 的设置已更新，请重试。');
      }
      touched.push({ route, want });
      await update(route, want);
      const saved = (await read()).find(r => r.id === route.id);
      if (!saved?.supported || saved.attached !== want || saved.base !== route.base) {
        throw new Error(route.id + ' 的线路未生效。');
      }
    }
  } catch (error) {
    const failures = [];
    for (const { route, want } of touched.reverse()) {
      try {
        const now = (await read()).find(r => r.id === route.id);
        if (!now?.supported || now.base !== route.base) throw new Error();
        if (now.attached === want) await update(route, !want);
      } catch { failures.push(route.id); }
    }
    if (failures.length) throw new Error('请重新切换以恢复 ' + failures.join('、') + ' 的地址。');
    throw error;
  }
}

function stripConnection(headers) {
  const fields = (headers.get('connection') || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const name of [...fields, 'host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate',
    'transfer-encoding', 'upgrade', 'trailer', 'te', 'content-length']) headers.delete(name);
}

function trackResponseStream(body, { onChunk, onDone, onError }) {
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          onDone();
          controller.close();
          return;
        }
        try { onChunk?.(value); } catch {}
        controller.enqueue(value);
      } catch (err) {
        try { onError?.(err); } catch {}
        onDone();
        controller.error(err);
      }
    },
    cancel(reason) {
      onDone();
      return reader.cancel(reason).catch(() => {});
    },
  });
}

export function extractContextBreakdown(bytes) {
  if (!ArrayBuffer.isView(bytes) || !bytes.byteLength || bytes.byteLength > 16 * 1024 * 1024) return null;
  try {
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(view));
    if (!parsed || typeof parsed !== 'object') return null;

    let instructionsBytes = 0;
    let toolsBytes = 0;
    let inputBytes = 0;

    if (parsed.instructions !== undefined && parsed.instructions !== null) {
      instructionsBytes += Buffer.byteLength(
        typeof parsed.instructions === 'string' ? parsed.instructions : JSON.stringify(parsed.instructions),
        'utf8',
      );
    }
    if (Array.isArray(parsed.tools) && parsed.tools.length > 0) {
      toolsBytes += Buffer.byteLength(JSON.stringify(parsed.tools), 'utf8');
    }
    if (parsed.input !== undefined && parsed.input !== null) {
      if (typeof parsed.input === 'string') {
        inputBytes += Buffer.byteLength(parsed.input, 'utf8');
      } else if (Array.isArray(parsed.input)) {
        for (const item of parsed.input) {
          const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
          if (item && (item.role === 'system' || item.role === 'developer')) {
            instructionsBytes += itemBytes;
          } else {
            inputBytes += itemBytes;
          }
        }
      } else {
        inputBytes += Buffer.byteLength(JSON.stringify(parsed.input), 'utf8');
      }
    }

    if (instructionsBytes + toolsBytes + inputBytes <= 0) return null;
    return { instructionsBytes, toolsBytes, inputBytes, time: Date.now() };
  } catch {
    return null;
  }
}

export function createRelayHandler({
  targets,
  enabled,
  report,
  onActivity,
  onBreakdown,
  onRouteFailure,
  onRouteSuccess,
  plainRoutes = new Map(),
  fetcher = fetch,
  compress = bytes => Bun.zstdCompress(bytes, { level: 3 }),
}) {
  return async request => {
    const url = new URL(request.url);
    const match = /^\/([a-zA-Z0-9][a-zA-Z0-9_-]*)\/v1(\/[a-zA-Z0-9_\-/]+)$/.exec(url.pathname);
    const base = match && targets.get(match[1]);
    if (!base || request.headers.has('origin') || request.headers.has('sec-fetch-site') ||
        !['GET', 'POST', 'DELETE'].includes(request.method)) return new Response(null, { status: 404 });
    const [, id, suffix] = match;
    const destination = base + suffix + url.search;
    const headers = new Headers(request.headers);
    stripConnection(headers);
    headers.set('accept-encoding', 'identity');
    const body = request.method === 'POST' ? new Uint8Array(await request.arrayBuffer()) : undefined;
    const isResponsesPost = request.method === 'POST' && suffix === '/responses';
    const sessionId = isResponsesPost
      ? (request.headers.get('session_id') ||
         request.headers.get('x-session-id') ||
         request.headers.get('conversation_id') ||
         extractSessionIdFromBody(body) ||
         '').trim()
      : '';
    if (body && isResponsesPost && typeof onBreakdown === 'function') {
      const breakdown = extractContextBreakdown(body);
      if (breakdown) onBreakdown(id, { ...breakdown, sessionId });
    }
    const trackActivity = isResponsesPost && typeof onActivity === 'function';
    const reqId = trackActivity ? randomUUID() : '';
    const acc = trackActivity
      ? { model: extractModelFromBody(body), deltaChars: 0, estOutputTokens: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0 }
      : null;
    const decoder = trackActivity ? new TextDecoder('utf-8', { fatal: false }) : null;
    let carry = '';
    let lastEmitAt = 0;
    let ended = false;
    let finish = () => {};
    if (trackActivity) {
      finish = () => {
        if (ended) return;
        ended = true;
        request.signal?.removeEventListener?.('abort', finish);
        if (decoder) {
          try {
            const tail = decoder.decode();
            if (carry || tail) parseSseChunk(carry, tail + '\n', acc);
          } catch {}
          carry = '';
        }
        onActivity('end', {
          id: reqId,
          sessionId,
          model: shortModelName(acc.model),
          estOutputTokens: acc.estOutputTokens,
          totalTokens: acc.totalTokens,
          outputTokens: acc.outputTokens,
          endedAt: Date.now(),
        });
      };
      onActivity('start', { id: reqId, provider: id, sessionId, model: acc.model, startedAt: Date.now() });
      if (request.signal?.aborted) finish();
      else request.signal?.addEventListener?.('abort', finish, { once: true });
    }
    const send = createUpstreamFetch({
      responsesURL: base + '/responses', compress,
      enabled: () => enabled(id) && plainRoutes.get(id) !== base,
      onPlainSuccess: () => {
        if (enabled(id) && targets.get(id) === base) plainRoutes.set(id, base);
      },
      async fetcher(target, options) {
        const response = await fetcher(target, options);
        if (body && suffix === '/responses') {
          report({ id, encoding: options.headers.get('content-encoding') || 'identity', status: response.status,
            original: body.byteLength, sent: options.body.byteLength, time: Date.now() });
        }
        return response;
      },
    });
    try {
      const upstream = await send(destination, { method: request.method, headers, body, signal: request.signal,
        redirect: 'manual', decompress: false, timeout: false });
      const reply = new Headers(upstream.headers);
      stripConnection(reply);
      const shouldWrapBody = trackActivity || typeof onRouteFailure === 'function' || typeof onRouteSuccess === 'function';
      if (shouldWrapBody) {
        if (trackActivity) onActivity('headers', { id: reqId, status: upstream.status });
        const ct = (reply.get('content-type') || '').toLowerCase();
        const inspectChunks = trackActivity && (ct.includes('text/event-stream') || ct.includes('application/json'));
        let streamErrored = false;
        const doneHandler = () => {
          finish();
          if (!streamErrored && !request.signal?.aborted && upstream.status < 500) {
            onRouteSuccess?.(id);
          }
        };
        const trackedBody = upstream.body
          ? trackResponseStream(upstream.body, {
              onChunk: inspectChunks
                ? chunk => {
                    const prevModel = acc.model;
                    const prevTotal = acc.totalTokens;
                    carry = parseSseChunk(carry, decoder.decode(chunk, { stream: true }), acc);
                    const now = Date.now();
                    if (acc.model !== prevModel || acc.totalTokens > prevTotal ||
                        (acc.estOutputTokens > 0 && now - lastEmitAt >= 600)) {
                      lastEmitAt = now;
                      onActivity('progress', {
                        id: reqId,
                        model: shortModelName(acc.model),
                        estOutputTokens: acc.estOutputTokens,
                        totalTokens: acc.totalTokens,
                        outputTokens: acc.outputTokens,
                      });
                    }
                  }
                : undefined,
              onError: err => {
                streamErrored = true;
                if (!request.signal?.aborted) {
                  onRouteFailure?.(id, 'stream', err);
                }
              },
              onDone: doneHandler,
            })
          : null;
        if (!trackedBody) doneHandler();
        return new Response(trackedBody, { headers: reply, status: upstream.status });
      }
      return new Response(upstream.body, { headers: reply, status: upstream.status });
    } catch (err) {
      finish();
      if (!request.signal?.aborted) {
        onRouteFailure?.(id, 'connect', err);
      }
      return Response.json({ error: { message: 'Codex 工具无法连接上游 ' + id } }, { status: 502 });
    }
  };
}

function resolveLegacy(routes) {
  const attached = routes.filter(r => r.attached && r.supported).map(r => r.id);
  if (attached.length) return attached;
  return routes.filter(r => LEGACY_IDS.includes(r.id) && r.supported).map(r => r.id);
}

const DEFAULT_COOLDOWNS_MS = [60_000, 120_000, 300_000];
const CONNECT_FAILURE_WINDOW_MS = 90_000;
const CONNECT_FAILURE_THRESHOLD = 2;

async function defaultProbeUpstream(base) {
  try {
    const res = await fetch(base + '/models', {
      method: 'HEAD',
      signal: AbortSignal.timeout(5000),
      redirect: 'manual',
    });
    await res.body?.cancel?.().catch(() => {});
    return res.status < 500;
  } catch {
    return false;
  }
}

export function relayController(directory, { onActivityChange, deps = {} } = {}) {
  const read = deps.read ?? (() => readRoutes(directory));
  const update = deps.update ?? setEndpoint;
  const rebindRoute = deps.rebind ?? (async route => {
    // Crash-safe detach -> reattach: never clear addresses while responses points at localhost.
    await update(route, false);
    await update(route, true);
  });
  const statsFile = deps.statsFile === null
    ? ''
    : (deps.statsFile || (typeof directory === 'string' && path.isAbsolute(directory)
      ? path.join(directory, 'plugin-data', 'relay-stats.json')
      : ''));
  const serve = deps.serve ?? (fetchFn => Bun.serve({
    hostname: '127.0.0.1',
    port: relayPort,
    idleTimeout: 0,
    maxRequestBodySize: 128 * 1024 * 1024,
    fetch: fetchFn,
  }));
  const probe = deps.probe ?? defaultProbeUpstream;
  const now = deps.now ?? (() => Date.now());
  const cooldownsMs = Array.isArray(deps.cooldownsMs) && deps.cooldownsMs.length
    ? deps.cooldownsMs
    : DEFAULT_COOLDOWNS_MS;
  const probeIntervalMs = deps.probeIntervalMs ?? 15_000;
  const stopDelayMs = deps.stopDelayMs ?? 30_000;

  let server;
  let enabledIds = new Set();
  let last = null;
  let scheduledStop;
  let probeTimer = null;
  let probing = false;
  let draining = false;
  let routeQueue = Promise.resolve();
  const targets = new Map();
  const plainRoutes = new Map();
  const lastByRoute = new Map();
  const statsByRoute = new Map();
  const failuresByRoute = new Map();
  const bypassedRoutes = new Map(); // id -> { reason, since, attempts, nextProbeAt, base }
  const inFlight = new Map();
  const lastCompletedBySession = new Map();
  const lastBreakdownBySession = new Map();
  let clearCompletedTimer = null;
  const DEFAULT_KEY = '__default__';

  const enqueueRouteOp = fn => {
    const p = routeQueue.then(fn, fn);
    routeQueue = p.catch(() => {});
    return p;
  };

  const activeSet = () => new Set([...enabledIds].filter(id => !bypassedRoutes.has(id)));

  const ensureServer = () => {
    if (server || draining) return;
    try {
      server = serve(handler);
    } catch {
      throw new Error('本地压缩端口 43178 无法启动，请检查端口占用。');
    }
  };

  const syncProbeTimer = () => {
    if (bypassedRoutes.size > 0 && !probeTimer && !draining) {
      probeTimer = setInterval(() => { probeBypassedRoutes().catch(() => {}); }, probeIntervalMs);
      probeTimer.unref?.();
    } else if ((bypassedRoutes.size === 0 || draining) && probeTimer) {
      clearInterval(probeTimer);
      probeTimer = null;
    }
  };

  const bypassRoute = (id, kind) => {
    if (draining || !enabledIds.has(id) || bypassedRoutes.has(id)) return;
    const t = now();
    if (kind === 'connect') {
      const list = (failuresByRoute.get(id) || []).filter(ts => t - ts <= CONNECT_FAILURE_WINDOW_MS);
      list.push(t);
      failuresByRoute.set(id, list);
      if (list.length < CONNECT_FAILURE_THRESHOLD) return;
    }
    const base = targets.get(id);
    if (!base) return;
    const reason = kind === 'stream' ? '流式连接异常断开' : '连接上游连续失败';
    bypassedRoutes.set(id, {
      reason,
      since: t,
      attempts: 0,
      nextProbeAt: t + cooldownsMs[0],
      base,
    });
    failuresByRoute.delete(id);
    syncProbeTimer();
    enqueueRouteOp(async () => {
      if (draining || !enabledIds.has(id) || !bypassedRoutes.has(id)) return;
      await switchRoutes(read, activeSet(), update);
    }).catch(() => {});
  };

  async function probeBypassedRoutes({ force = false } = {}) {
    if (probing || draining || !bypassedRoutes.size) return;
    probing = true;
    try {
      const entries = [...bypassedRoutes.entries()];
      for (const [id, entry] of entries) {
        if (!enabledIds.has(id)) {
          bypassedRoutes.delete(id);
          continue;
        }
        if (!force && now() < entry.nextProbeAt) continue;
        const ok = await probe(entry.base).catch(() => false);
        if (!ok) {
          entry.attempts += 1;
          entry.nextProbeAt = now() + cooldownsMs[Math.min(entry.attempts, cooldownsMs.length - 1)];
          continue;
        }
        try {
          await enqueueRouteOp(async () => {
            if (draining || !enabledIds.has(id)) return;
            ensureServer();
            targets.set(id, entry.base);
            const desired = activeSet();
            desired.add(id);
            await switchRoutes(read, desired, update);
            bypassedRoutes.delete(id);
            failuresByRoute.delete(id);
          });
        } catch {
          entry.attempts += 1;
          entry.nextProbeAt = now() + cooldownsMs[Math.min(entry.attempts, cooldownsMs.length - 1)];
        }
      }
    } finally {
      probing = false;
      syncProbeTimer();
    }
  }

  const pruneCompleted = () => {
    const cutoff = now() - 6000;
    for (const [k, v] of lastCompletedBySession) {
      if (!v || v.endedAt < cutoff) lastCompletedBySession.delete(k);
    }
  };
  const pruneBreakdowns = () => {
    const cutoff = now() - 30 * 60 * 1000;
    for (const [k, v] of lastBreakdownBySession) {
      if (!v || v.time < cutoff) lastBreakdownBySession.delete(k);
    }
  };
  const emptyStats = () => ({ requests: 0, compressed: 0, skipped: 0, originalBytes: 0, sentBytes: 0, savedBytes: 0 });
  const toCount = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.trunc(Number(v)) : 0);
  let statsTimer = null;
  let statsDirty = false;
  let statsWriting = false;

  const sanitizeStats = src => {
    const s = emptyStats();
    if (!src || typeof src !== 'object') return s;
    s.requests = toCount(src.requests);
    s.compressed = toCount(src.compressed);
    s.skipped = toCount(src.skipped);
    s.originalBytes = toCount(src.originalBytes);
    s.sentBytes = toCount(src.sentBytes);
    s.savedBytes = toCount(src.savedBytes);
    return s;
  };

  const sanitizeLast = src => {
    if (!src || typeof src !== 'object' || typeof src.id !== 'string') return null;
    return {
      id: src.id,
      encoding: src.encoding === 'zstd' ? 'zstd' : 'identity',
      status: toCount(src.status),
      original: toCount(src.original),
      sent: toCount(src.sent),
      time: toCount(src.time),
    };
  };

  const serializeStats = () => JSON.stringify({
    last,
    statsByRoute: Object.fromEntries(statsByRoute),
    lastByRoute: Object.fromEntries(lastByRoute),
  }, null, 2) + '\n';

  const loadStatsSync = () => {
    if (!statsFile) return;
    try {
      const parsed = JSON.parse(readFileSync(statsFile, 'utf8'));
      if (parsed?.statsByRoute && typeof parsed.statsByRoute === 'object') {
        for (const [id, st] of Object.entries(parsed.statsByRoute)) {
          if (VALID_PROVIDER_ID.test(id)) statsByRoute.set(id, sanitizeStats(st));
        }
      }
      if (parsed?.lastByRoute && typeof parsed.lastByRoute === 'object') {
        for (const [id, item] of Object.entries(parsed.lastByRoute)) {
          const clean = sanitizeLast(item);
          if (VALID_PROVIDER_ID.test(id) && clean) lastByRoute.set(id, clean);
        }
      }
      const cleanLast = sanitizeLast(parsed?.last);
      if (cleanLast) last = cleanLast;
    } catch {}
  };

  const writeStatsNow = async () => {
    if (!statsFile || statsWriting) return;
    statsWriting = true;
    try {
      while (statsDirty) {
        statsDirty = false;
        const payload = serializeStats();
        await mkdir(path.dirname(statsFile), { recursive: true });
        const tmp = statsFile + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(tmp, payload, { mode: 0o600 });
          await rename(tmp, statsFile);
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => {});
          throw err;
        }
      }
    } catch {} finally {
      statsWriting = false;
    }
  };

  const flushStatsSync = () => {
    clearTimeout(statsTimer);
    statsTimer = null;
    if (!statsFile || !statsDirty) return;
    statsDirty = false;
    try {
      mkdirSync(path.dirname(statsFile), { recursive: true });
      const tmp = statsFile + '.' + randomUUID() + '.tmp';
      writeFileSync(tmp, serializeStats(), { mode: 0o600 });
      renameSync(tmp, statsFile);
    } catch {}
  };

  const scheduleStatsWrite = () => {
    if (!statsFile) return;
    statsDirty = true;
    if (statsTimer) return;
    statsTimer = setTimeout(() => {
      statsTimer = null;
      writeStatsNow().catch(() => {});
    }, 1000);
    statsTimer.unref?.();
  };

  loadStatsSync();
  const handler = createRelayHandler({
    targets,
    plainRoutes,
    fetcher: deps.fetcher ?? fetch,
    compress: deps.compress ?? (bytes => Bun.zstdCompress(bytes, { level: 3 })),
    enabled: id => enabledIds.has(id) && !bypassedRoutes.has(id),
    onRouteFailure: (id, kind) => bypassRoute(id, kind),
    onRouteSuccess: id => { failuresByRoute.delete(id); },
    onBreakdown: (_id, breakdown) => {
      pruneBreakdowns();
      const key = breakdown?.sessionId || DEFAULT_KEY;
      lastBreakdownBySession.set(key, breakdown);
    },
    onActivity: (event, payload) => {
      if (event === 'start') {
        inFlight.set(payload.id, {
          id: payload.id,
          provider: payload.provider,
          sessionId: payload.sessionId || '',
          model: payload.model || '',
          phase: 'requesting',
          startedAt: payload.startedAt,
          estOutputTokens: 0,
          totalTokens: 0,
          outputTokens: 0,
        });
        onActivityChange?.();
      } else if (event === 'headers') {
        const entry = inFlight.get(payload.id);
        if (entry) {
          entry.phase = 'streaming';
          onActivityChange?.();
        }
      } else if (event === 'progress') {
        const entry = inFlight.get(payload.id);
        if (entry) {
          if (payload.model) entry.model = payload.model;
          if (payload.estOutputTokens > 0) entry.estOutputTokens = payload.estOutputTokens;
          if (payload.totalTokens > 0) entry.totalTokens = payload.totalTokens;
          if (payload.outputTokens > 0) entry.outputTokens = payload.outputTokens;
          onActivityChange?.();
        }
      } else if (event === 'end') {
        const entry = inFlight.get(payload.id);
        if (inFlight.delete(payload.id)) {
          const endedAt = payload.endedAt || Date.now();
          if (entry && endedAt - entry.startedAt >= 1000) {
            const totalTokens = payload.totalTokens || entry.totalTokens || 0;
            const outputTokens = payload.outputTokens || entry.outputTokens || 0;
            const estOutputTokens = payload.estOutputTokens || entry.estOutputTokens || 0;
            const exact = totalTokens || outputTokens;
            const sessionId = payload.sessionId || entry.sessionId || '';
            const completed = {
              sessionId,
              model: payload.model || entry.model || '',
              startedAt: entry.startedAt,
              endedAt,
              durationSec: Math.max(1, Math.round((endedAt - entry.startedAt) / 1000)),
              tokens: exact || estOutputTokens,
              outputTokens,
              approxTokens: !exact && estOutputTokens > 0,
            };
            pruneCompleted();
            lastCompletedBySession.set(sessionId || DEFAULT_KEY, completed);
            clearTimeout(clearCompletedTimer);
            clearCompletedTimer = setTimeout(() => {
              pruneCompleted();
              onActivityChange?.();
            }, 6200);
            clearCompletedTimer.unref?.();
          }
          onActivityChange?.();
        }
      }
    },
    report: event => {
      last = event;
      lastByRoute.set(event.id, event);
      const stats = statsByRoute.get(event.id) ?? emptyStats();
      stats.requests += 1;
      if (event.encoding === 'zstd') {
        stats.compressed += 1;
        stats.originalBytes += event.original;
        stats.sentBytes += event.sent;
        stats.savedBytes += Math.max(0, event.original - event.sent);
      } else {
        stats.skipped += 1;
      }
      statsByRoute.set(event.id, stats);
      scheduleStatsWrite();
    },
  });

  return {
    async apply(target, { rebind = false, tolerateUnsupported = false } = {}) {
      return enqueueRouteOp(async () => {
        draining = false;
        const routes = await read();
        let desired;
        if (target === null) {
          desired = new Set(resolveLegacy(routes));
        } else if (typeof target === 'boolean') {
          if (target && !routes.length) throw new Error('没有找到已配置的中转站。');
          const supported = routes.filter(r => r.supported);
          if (target && !supported.length) throw new Error('没有支持压缩的 Responses 供应商。');
          desired = new Set(target ? supported.map(r => r.id) : []);
        } else {
          const requested = new Set(target);
          if (tolerateUnsupported) {
            const supportedIds = new Set(routes.filter(r => r.supported).map(r => r.id));
            desired = new Set([...requested].filter(id => supportedIds.has(id)));
          } else {
            desired = requested;
          }
        }

        clearTimeout(scheduledStop);
        if (desired.size > 0) {
          for (const r of routes) {
            if (desired.has(r.id) && r.supported) targets.set(r.id, r.base);
          }
          ensureServer();
        }

        // Manual apply clears bypass state for touched or disabled routes.
        for (const r of routes) {
          if (enabledIds.has(r.id) !== desired.has(r.id) || !desired.has(r.id)) {
            bypassedRoutes.delete(r.id);
            failuresByRoute.delete(r.id);
          }
        }
        const activeDesired = new Set([...desired].filter(id => !bypassedRoutes.has(id)));
        const alreadyAttached = rebind
          ? routes.filter(r => r.attached && r.supported && activeDesired.has(r.id))
          : [];
        const switchRead = tolerateUnsupported
          ? async () => (await read()).filter(r => r.supported)
          : read;
        await switchRoutes(switchRead, activeDesired, update);

        // Reset Magpie's sticky failover pointer on already-attached routes when requested.
        for (const r of alreadyAttached) {
          plainRoutes.delete(r.id);
          failuresByRoute.delete(r.id);
          await rebindRoute(r).catch(() => {});
        }

        for (const r of routes) {
          const wasOn = enabledIds.has(r.id);
          const isOn = desired.has(r.id);
          if (wasOn !== isOn) {
            plainRoutes.delete(r.id);
            if (!isOn) {
              targets.delete(r.id);
              lastByRoute.delete(r.id);
            }
          }
        }
        if (desired.size === 0 && !statsFile) last = null;
        enabledIds = desired;
        syncProbeTimer();

        // Let already-routed requests finish while the gateway refreshes its cache.
        if (enabledIds.size === 0 && server) {
          scheduledStop = setTimeout(() => {
            if (enabledIds.size === 0 && server) {
              server.stop(false);
              server = null;
              targets.clear();
            }
          }, stopDelayMs).unref();
        }
        return Array.from(enabledIds);
      });
    },
    async rebind(ids) {
      return enqueueRouteOp(async () => {
        draining = false;
        const filter = Array.isArray(ids) ? new Set(ids) : null;
        const routes = await read();
        const targetsToRebind = routes.filter(r =>
          r.supported &&
          enabledIds.has(r.id) &&
          !bypassedRoutes.has(r.id) &&
          (!filter || filter.has(r.id)),
        );
        if (targetsToRebind.length > 0) {
          for (const r of targetsToRebind) targets.set(r.id, r.base);
          ensureServer();
        }
        for (const r of targetsToRebind) {
          plainRoutes.delete(r.id);
          failuresByRoute.delete(r.id);
          if (r.attached) {
            await rebindRoute(r);
          } else {
            await update(r, true);
          }
        }
        return targetsToRebind.map(r => r.id);
      });
    },
    async resetStats() {
      statsByRoute.clear();
      lastByRoute.clear();
      last = null;
      clearTimeout(statsTimer);
      statsTimer = null;
      statsDirty = Boolean(statsFile);
      await writeStatsNow();
    },
    async status() {
      const summary = {
        enabledCount: enabledIds.size,
        bypassedCount: bypassedRoutes.size,
        requests: 0,
        compressed: 0,
        originalBytes: 0,
        sentBytes: 0,
        savedBytes: 0,
      };
      const routes = (await read()).map(({ id, name, attached, supported, reason, base }) => {
        const isEnabled = enabledIds.has(id);
        const bypass = bypassedRoutes.get(id);
        const stats = statsByRoute.get(id) ?? emptyStats();
        summary.requests += stats.requests;
        summary.compressed += stats.compressed;
        summary.originalBytes += stats.originalBytes;
        summary.sentBytes += stats.sentBytes;
        summary.savedBytes += stats.savedBytes;
        return {
          id,
          name,
          attached,
          supported,
          reason,
          enabled: isEnabled,
          bypassed: bypass ? { reason: bypass.reason, since: bypass.since, nextProbeAt: bypass.nextProbeAt } : null,
          plain: isEnabled && !bypass && attached && plainRoutes.get(id) === base,
          active: !bypass && attached && supported && isEnabled && Boolean(server) && targets.get(id) === base,
          last: lastByRoute.get(id) ?? null,
          stats,
        };
      });
      return { routes, last, summary, running: Boolean(server && enabledIds.size > 0) };
    },
    probeNow() {
      return probeBypassedRoutes({ force: true });
    },
    drain() {
      draining = true;
      flushStatsSync();
      clearTimeout(scheduledStop);
      scheduledStop = null;
      if (probeTimer) {
        clearInterval(probeTimer);
        probeTimer = null;
      }
      if (server) {
        try { server.stop(false); } catch {}
        server = null;
      }
    },
    getInFlight() {
      const cutoff = Date.now() - 600_000;
      for (const [key, entry] of inFlight) {
        if (!Number.isFinite(entry?.startedAt) || entry.startedAt < cutoff) inFlight.delete(key);
      }
      return Array.from(inFlight.values());
    },
    getLastCompleted(sessionIds) {
      pruneCompleted();
      if (sessionIds === undefined) {
        let newest = null;
        for (const v of lastCompletedBySession.values()) {
          if (!newest || v.endedAt > newest.endedAt) newest = v;
        }
        return newest;
      }
      const list = Array.isArray(sessionIds) ? sessionIds : [...(sessionIds || [])];
      let newest = null;
      for (const sid of list) {
        if (!sid) continue;
        const entry = lastCompletedBySession.get(sid);
        if (entry && (!newest || entry.endedAt > newest.endedAt)) newest = entry;
      }
      return newest;
    },
    getLastBreakdown(sessionId) {
      pruneBreakdowns();
      if (sessionId === undefined) {
        let newest = null;
        for (const v of lastBreakdownBySession.values()) {
          if (!newest || v.time > newest.time) newest = v;
        }
        return newest;
      }
      if (sessionId) {
        return lastBreakdownBySession.get(sessionId) || lastBreakdownBySession.get(DEFAULT_KEY) || null;
      }
      return lastBreakdownBySession.get(DEFAULT_KEY) || null;
    },
  };
}
