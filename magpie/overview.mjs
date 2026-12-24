import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const DEFAULT_GATEWAY = 'http://127.0.0.1:3425';
const DEFAULT_TTL_MS = 30_000;

function resolveMagpieCommand() {
  const exe = process.env.MAGPIE_EXE;
  const consoleExe = exe && path.join(path.dirname(exe), 'magpie.com');
  if (consoleExe && existsSync(consoleExe)) return consoleExe;
  return exe || 'magpie';
}

function toFiniteNonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function formatLocalDate(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

export function parseUsageCsv(csvText) {
  if (typeof csvText !== 'string' || !csvText.trim()) return [];
  const rawLines = csvText.replace(/^\uFEFF/, '').split(/\r?\n/);
  let headers = null;
  const rows = [];
  for (const line of rawLines) {
    if (!line.trim()) continue;
    const cols = parseCsvLine(line);
    if (!headers) {
      headers = cols.map(h => h.trim());
      continue;
    }
    const row = {};
    for (let i = 0; i < headers.length; i++) {
      if (headers[i]) row[headers[i]] = cols[i] ?? '';
    }
    rows.push(row);
  }
  return rows;
}

function computeCacheHitPct(uncachedInput, cacheRead) {
  const denom = uncachedInput + cacheRead;
  if (denom <= 0) return null;
  return Math.round((1000 * cacheRead) / denom) / 10;
}

export function aggregateCodexToday(rows, { now = Date.now() } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  let calls = 0;
  let errorCalls = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let costUsd = 0;
  let ttftSumMs = 0;
  let ttftCount = 0;
  let tpsOutTokens = 0;
  let tpsGenMs = 0;
  const sessions = new Set();
  const byProvider = new Map();
  const byModel = new Map();

  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    if (String(row.agent || '').trim().toLowerCase() !== 'codex') continue;

    calls += 1;
    const status = Number(row.status);
    const isErr = String(row.error || '').toLowerCase() === 'true' || (Number.isFinite(status) && status >= 400);
    if (isErr) errorCalls += 1;

    const inp = toFiniteNonNeg(row.input_tokens);
    const cr = toFiniteNonNeg(row.cache_read_tokens);
    const cw = toFiniteNonNeg(row.cache_write_tokens);
    const out = toFiniteNonNeg(row.output_tokens);
    const reas = toFiniteNonNeg(row.reasoning_tokens);
    const total = inp + cr + cw + out;
    const cost = Number(row.cost_usd);
    const validCost = Number.isFinite(cost) && cost > 0 ? cost : 0;

    uncachedInputTokens += inp;
    cacheReadTokens += cr;
    cacheWriteTokens += cw;
    outputTokens += out;
    reasoningTokens += reas;
    costUsd += validCost;

    const ttftMs = Number(row.ttft_ms);
    const durMs = Number(row.duration_ms);
    if (Number.isFinite(ttftMs) && ttftMs > 0) {
      ttftSumMs += ttftMs;
      ttftCount += 1;
      if (out > 0 && Number.isFinite(durMs) && durMs - ttftMs >= 200) {
        tpsOutTokens += out;
        tpsGenMs += (durMs - ttftMs);
      }
    }

    const sessionId = String(row.session || '').trim();
    if (sessionId) sessions.add(sessionId);

    const providerId = String(row.provider || '').trim() || 'unknown';
    let pEntry = byProvider.get(providerId);
    if (!pEntry) {
      pEntry = {
        id: providerId,
        calls: 0,
        errorCalls: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      };
      byProvider.set(providerId, pEntry);
    }
    pEntry.calls += 1;
    if (isErr) pEntry.errorCalls += 1;
    pEntry.uncachedInputTokens += inp;
    pEntry.cacheReadTokens += cr;
    pEntry.cacheWriteTokens += cw;
    pEntry.outputTokens += out;
    pEntry.totalTokens += total;
    pEntry.costUsd += validCost;

    const modelName = String(row.model || row.served_model || '').trim() || 'unknown';
    const modelKey = providerId === 'unknown' ? modelName : `${providerId}/${modelName}`;
    let mEntry = byModel.get(modelKey);
    if (!mEntry) {
      mEntry = {
        id: modelKey,
        provider: providerId,
        model: modelName,
        calls: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      };
      byModel.set(modelKey, mEntry);
    }
    mEntry.calls += 1;
    mEntry.uncachedInputTokens += inp;
    mEntry.cacheReadTokens += cr;
    mEntry.totalTokens += total;
    mEntry.costUsd += validCost;
  }

  const totalTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  const providers = [...byProvider.values()]
    .map(p => ({
      id: p.id,
      calls: p.calls,
      errorCalls: p.errorCalls,
      totalTokens: p.totalTokens,
      uncachedInputTokens: p.uncachedInputTokens,
      cacheReadTokens: p.cacheReadTokens,
      cacheWriteTokens: p.cacheWriteTokens,
      outputTokens: p.outputTokens,
      cacheHitPct: computeCacheHitPct(p.uncachedInputTokens, p.cacheReadTokens),
      costUsd: p.costUsd,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);

  const models = [...byModel.values()]
    .map(m => ({
      id: m.id,
      provider: m.provider,
      model: m.model,
      calls: m.calls,
      totalTokens: m.totalTokens,
      cacheHitPct: computeCacheHitPct(m.uncachedInputTokens, m.cacheReadTokens),
      costUsd: m.costUsd,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls)
    .slice(0, 6);

  return {
    date: formatLocalDate(now),
    calls,
    errorCalls,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    cacheHitPct: computeCacheHitPct(uncachedInputTokens, cacheReadTokens),
    costUsd,
    avgTtftSec: ttftCount > 0 ? Math.round((ttftSumMs / ttftCount) / 100) / 10 : null,
    avgTps: tpsGenMs > 0 ? Math.round(tpsOutTokens / (tpsGenMs / 1000)) : null,
    sessionCount: sessions.size,
    providers,
    models,
  };
}

function normalizeWindow(w) {
  if (!w || typeof w !== 'object') return null;
  const remaining = Number(w.remaining);
  const used = Number(w.used);
  return {
    name: String(w.name || '').trim(),
    used: Number.isFinite(used) ? used : null,
    remaining: Number.isFinite(remaining) ? remaining : null,
    resetsAt: typeof w.resetsAt === 'string' ? w.resetsAt : '',
    unlimited: w.unlimited === true,
    display: typeof w.display === 'string' ? w.display : '',
  };
}

function normalizeBalanceKey(balance) {
  return String(balance || '').trim().replace(/\s+/g, '');
}

export function normalizeQuotas(raw, { activeProviders = [] } = {}) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.data) ? raw.data : []);
  const mapped = list
    .filter(item => item && typeof item === 'object' && typeof item.provider === 'string')
    .map((item, idx) => ({
      provider: item.provider,
      name: String(item.name || item.provider).trim(),
      kind: String(item.kind || '').trim(),
      user: typeof item.user === 'string' ? item.user.trim() : '',
      plan: typeof item.plan === 'string' ? item.plan.trim() : '',
      balance: typeof item.balance === 'string' ? item.balance.trim() : '',
      sharedBalance: typeof item.sharedBalance === 'string' ? item.sharedBalance.trim() : '',
      windows: Array.isArray(item.windows) ? item.windows.map(normalizeWindow).filter(Boolean) : [],
      error: typeof item.error === 'string' ? item.error.trim() : '',
      last: item.last === true,
      readAt: typeof item.readAt === 'string' ? item.readAt : '',
      keyName: typeof item.keyName === 'string'
        ? item.keyName.trim()
        : (typeof item.key === 'string' ? item.key.trim() : ''),
      _idx: idx,
    }));

  // Collapse shared-wallet multi-key balance entries while keeping distinct accounts/balances.
  const deduped = [];
  const walletIndex = new Map();
  for (const item of mapped) {
    const canDedupe = item.kind === 'balance' && item.windows.length === 0 && !item.error;
    const isEmailUser = item.user.includes('@');
    if (canDedupe && !isEmailUser) {
      const balKey = normalizeBalanceKey(item.balance);
      const dedupeKey = item.sharedBalance
        ? `${item.provider}|shared:${item.sharedBalance}|${balKey}`
        : `${item.provider}|bal:${balKey}`;
      const existingPos = walletIndex.get(dedupeKey);
      if (existingPos !== undefined) {
        if (item.last && !deduped[existingPos].last) {
          deduped[existingPos] = item;
        }
        continue;
      }
      walletIndex.set(dedupeKey, deduped.length);
    }
    deduped.push(item);
  }

  const activeOrder = new Map(activeProviders.map((id, i) => [id, i]));
  deduped.sort((a, b) => {
    const aActive = activeOrder.has(a.provider);
    const bActive = activeOrder.has(b.provider);
    const aTier = (aActive || a.provider === 'codex' || a.last) ? 0
      : (a.kind === 'balance' && a.balance && !a.error) ? 1 : 2;
    const bTier = (bActive || b.provider === 'codex' || b.last) ? 0
      : (b.kind === 'balance' && b.balance && !b.error) ? 1 : 2;
    if (aTier !== bTier) return aTier - bTier;
    if (aTier === 0) {
      const aRank = aActive ? activeOrder.get(a.provider) : (a.last ? 100 : a.provider === 'codex' ? 101 : 102);
      const bRank = bActive ? activeOrder.get(b.provider) : (b.last ? 100 : b.provider === 'codex' ? 101 : 102);
      if (aRank !== bRank) return aRank - bRank;
    }
    return a._idx - b._idx;
  });

  return deduped.map(({ _idx, sharedBalance, ...rest }) => rest);
}

function summarizeRelay(status) {
  if (!status || typeof status !== 'object') {
    return { enabledCount: 0, bypassedCount: 0, compressed: 0, savedBytes: 0, originalBytes: 0 };
  }
  const s = status.summary || {};
  return {
    enabledCount: toFiniteNonNeg(s.enabledCount),
    bypassedCount: toFiniteNonNeg(s.bypassedCount),
    compressed: toFiniteNonNeg(s.compressed),
    savedBytes: toFiniteNonNeg(s.savedBytes),
    originalBytes: toFiniteNonNeg(s.originalBytes),
  };
}

export function createOverviewReader({ getRelayStatus, deps = {} } = {}) {
  const now = deps.now ?? (() => Date.now());
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
  const gatewayUrl = (deps.gatewayUrl || process.env.MAGPIE_GATEWAY || DEFAULT_GATEWAY).replace(/\/+$/, '');

  const fetchUsageCsv = deps.fetchUsageCsv ?? (async () => {
    const cmd = resolveMagpieCommand();
    const { stdout } = await execute(
      cmd,
      ['usage', '--csv', 'today', '--agent', 'codex'],
      { windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
    );
    return stdout;
  });

  const fetchQuotas = deps.fetchQuotas ?? (async () => {
    try {
      const res = await fetch(`${gatewayUrl}/v1/magpie/quotas`, {
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) return await res.json();
    } catch {}
    const cmd = resolveMagpieCommand();
    const { stdout } = await execute(
      cmd,
      ['quota', '--json'],
      { windowsHide: true, timeout: 8_000, maxBuffer: 4 * 1024 * 1024 },
    );
    return JSON.parse(stdout);
  });

  let cache = null;
  let inFlight = null;

  async function loadFresh() {
    const ts = now();
    const [usageRes, quotasRes, relayRes] = await Promise.allSettled([
      fetchUsageCsv(),
      fetchQuotas(),
      typeof getRelayStatus === 'function' ? getRelayStatus() : Promise.resolve(null),
    ]);

    let today;
    let usageError = '';
    if (usageRes.status === 'fulfilled') {
      const rows = parseUsageCsv(usageRes.value);
      today = aggregateCodexToday(rows, { now: ts });
    } else {
      usageError = usageRes.reason?.message || '读取今日用量失败';
      today = cache?.today || aggregateCodexToday([], { now: ts });
    }

    let quotas;
    let quotasError = '';
    const activeProviders = today.providers.map(p => p.id);
    if (quotasRes.status === 'fulfilled') {
      quotas = normalizeQuotas(quotasRes.value, { activeProviders });
    } else {
      quotasError = quotasRes.reason?.message || '读取余额与额度失败';
      quotas = cache?.quotas || [];
    }

    const relay = relayRes.status === 'fulfilled'
      ? summarizeRelay(relayRes.value)
      : (cache?.relay || summarizeRelay(null));

    const result = {
      updatedAt: ts,
      date: formatLocalDate(ts),
      today,
      quotas,
      relay,
      usageError,
      quotasError,
    };
    cache = result;
    return result;
  }

  async function read({ force = false } = {}) {
    if (!force && cache && (now() - cache.updatedAt) < ttlMs) {
      return cache;
    }
    if (inFlight) return inFlight;
    inFlight = loadFresh().finally(() => { inFlight = null; });
    return inFlight;
  }

  return { read };
}
