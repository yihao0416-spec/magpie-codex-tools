import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { openDatabase } from './sqlite.mjs';

const TAIL_BYTES = 65536;
const RELAY_MAX_AGE_MS = 600_000;
const COMPLETED_TTL_MS = 6_000;
const MODEL_KEY = Buffer.from('"model"');
const MODEL_FIELD_RE = /^"model"\s*:\s*"([^"]{1,160})"/;
const SESSION_KEYS = [
  { key: Buffer.from('"prompt_cache_key"'), re: /^"prompt_cache_key"\s*:\s*"([^"]{8,128})"/ },
  { key: Buffer.from('"session_id"'), re: /^"session_id"\s*:\s*"([^"]{8,128})"/ },
  { key: Buffer.from('"conversation_id"'), re: /^"conversation_id"\s*:\s*"([^"]{8,128})"/ },
];
const SKIP_MODEL_NAMES = new Set(['string', 'object', 'array', 'number', 'integer', 'boolean']);
const DELTA_EVENT_TYPES = new Set([
  'response.output_text.delta',
  'response.reasoning_summary_text.delta',
  'response.reasoning_text.delta',
  'response.function_call_arguments.delta',
]);
const textDecoder = new TextDecoder('utf-8', { fatal: false });

export function shortModelName(model) {
  if (typeof model !== 'string') return '';
  const trimmed = model.trim();
  if (!trimmed) return '';
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1).trim() : trimmed;
}

export function extractModelFromBody(bytes) {
  if (!ArrayBuffer.isView(bytes) || !bytes.byteLength) return '';
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  while (pos < buf.length) {
    const idx = buf.indexOf(MODEL_KEY, pos);
    if (idx < 0) break;
    const snippet = textDecoder.decode(buf.subarray(idx, Math.min(buf.length, idx + 220)));
    const match = MODEL_FIELD_RE.exec(snippet);
    if (match) {
      const candidate = shortModelName(match[1]);
      if (candidate && !SKIP_MODEL_NAMES.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    pos = idx + MODEL_KEY.length;
  }
  return '';
}

export function extractSessionIdFromBody(bytes) {
  if (!ArrayBuffer.isView(bytes) || !bytes.byteLength) return '';
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const { key, re } of SESSION_KEYS) {
    let pos = 0;
    while (pos < buf.length) {
      const idx = buf.indexOf(key, pos);
      if (idx < 0) break;
      const snippet = textDecoder.decode(buf.subarray(idx, Math.min(buf.length, idx + 220)));
      const match = re.exec(snippet);
      if (match) {
        const candidate = match[1].trim();
        if (candidate && !SKIP_MODEL_NAMES.has(candidate.toLowerCase())) {
          return candidate;
        }
      }
      pos = idx + key.length;
    }
  }
  return '';
}

export function parseSseChunk(carry, chunkText, acc) {
  const combined = (carry || '') + (chunkText || '');
  const lines = combined.split('\n');
  const nextCarry = lines.pop() ?? '';
  if (!acc || typeof acc !== 'object') return nextCarry;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payloadStr = line.slice(5).trim();
    if (!payloadStr || payloadStr === '[DONE]' || payloadStr[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(payloadStr); }
    catch { continue; }

    if (!acc.model) {
      const m = shortModelName(obj?.response?.model || obj?.model || '');
      if (m && !SKIP_MODEL_NAMES.has(m.toLowerCase())) acc.model = m;
    }

    if (DELTA_EVENT_TYPES.has(obj?.type) && typeof obj?.delta === 'string' && obj.delta.length > 0) {
      acc.deltaChars = (acc.deltaChars || 0) + obj.delta.length;
      acc.estOutputTokens = Math.max(1, Math.round(acc.deltaChars / 3.5));
    }

    const usage = obj?.response?.usage || obj?.usage;
    if (usage && typeof usage === 'object') {
      const inputTokens = Number(usage.input_tokens);
      const outputTokens = Number(usage.output_tokens);
      const totalTokens = Number(usage.total_tokens);
      if (Number.isFinite(inputTokens) && inputTokens >= 0) acc.inputTokens = inputTokens;
      if (Number.isFinite(outputTokens) && outputTokens >= 0) acc.outputTokens = outputTokens;
      if (Number.isFinite(totalTokens) && totalTokens > 0) {
        acc.totalTokens = totalTokens;
      } else if ((Number.isFinite(inputTokens) && inputTokens > 0) || (Number.isFinite(outputTokens) && outputTokens > 0)) {
        acc.totalTokens = Math.max(0, (Number.isFinite(inputTokens) ? inputTokens : 0) + (Number.isFinite(outputTokens) ? outputTokens : 0));
      }
    }
  }
  return nextCarry;
}

function parseTimestampMs(raw, fallbackMs) {
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackMs;
}

function safeNum(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0;
}

export function parseTailActivity(text, fallbackModel = '', fallbackMs = Date.now()) {
  if (typeof text !== 'string' || !text.trim()) return null;
  let model = shortModelName(fallbackModel);
  let active = false;
  let phase = 'requesting';
  let phaseStartedAt = 0;
  let lastEventAt = 0;
  let lastTokens = 0;
  let turnTokens = 0;
  let turnOutputTokens = 0;
  let turnHasUsageRecord = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(line); }
    catch { continue; }
    const ts = parseTimestampMs(obj?.timestamp, fallbackMs);
    if (ts > lastEventAt) lastEventAt = ts;

    const rootType = obj?.type;
    const payload = obj?.payload && typeof obj.payload === 'object' ? obj.payload : null;
    const pType = payload?.type;

    if (rootType === 'turn_context') {
      const m = shortModelName(payload?.model);
      if (m) model = m;
      continue;
    }
    if (rootType === 'token_usage_record') {
      const m = shortModelName(payload?.model);
      if (m) model = m;
      const u = payload?.usage && typeof payload.usage === 'object' ? payload.usage : null;
      if (u && active) {
        const inTok = safeNum(u.input_tokens);
        const outTok = safeNum(u.output_tokens);
        const tot = safeNum(u.total_tokens) || (inTok + outTok);
        if (tot > 0 || outTok > 0) {
          turnHasUsageRecord = true;
          lastTokens = tot || outTok;
          turnTokens += tot;
          turnOutputTokens += outTok;
        }
      }
      continue;
    }
    if (rootType === 'event_msg') {
      if (pType === 'task_started') {
        active = true;
        phase = 'requesting';
        phaseStartedAt = ts;
        lastTokens = 0;
        turnTokens = 0;
        turnOutputTokens = 0;
        turnHasUsageRecord = false;
      } else if (pType === 'task_complete' || pType === 'turn_aborted') {
        active = false;
      } else if (pType === 'token_count' && active) {
        const last = payload?.info?.last_token_usage;
        if (last && typeof last === 'object') {
          const tot = safeNum(last.total_tokens) || (safeNum(last.input_tokens) + safeNum(last.output_tokens));
          const outTok = safeNum(last.output_tokens);
          if (!turnHasUsageRecord && (tot > 0 || outTok > 0)) {
            lastTokens = tot || outTok;
            turnTokens += tot;
            turnOutputTokens += outTok;
          } else if (lastTokens === 0 && tot > 0) {
            lastTokens = tot;
          }
        }
        if (phase !== 'requesting') {
          phase = 'requesting';
          phaseStartedAt = ts;
        }
      }
      continue;
    }
    if (rootType === 'response_item' && payload) {
      if (pType === 'message' && payload.role === 'user') {
        if (active) {
          phase = 'requesting';
          phaseStartedAt = ts;
        }
      } else if (pType === 'custom_tool_call_output' || pType === 'function_call_output') {
        active = true;
        phase = 'requesting';
        phaseStartedAt = ts;
      } else if (pType === 'reasoning') {
        active = true;
        phase = 'thinking';
        phaseStartedAt = ts;
      } else if (pType === 'custom_tool_call' || pType === 'function_call') {
        active = true;
        phase = 'tool';
        phaseStartedAt = ts;
      }
    }
  }

  if (!active) return null;
  const effectiveLast = lastEventAt || fallbackMs;
  return {
    model,
    phase,
    startedAt: phaseStartedAt || effectiveLast,
    lastEventAt: effectiveLast,
    tokens: turnTokens || lastTokens || 0,
    outputTokens: turnOutputTokens || 0,
  };
}

function stripExtendedPrefix(filePath) {
  return typeof filePath === 'string' && filePath.startsWith('\\\\?\\') ? filePath.slice(4) : filePath;
}

function safeSessionPath(codexHome, rawPath) {
  if (!rawPath || !codexHome) return '';
  const cleaned = stripExtendedPrefix(rawPath);
  const sessionsRoot = path.resolve(codexHome, 'sessions') + path.sep;
  const resolved = path.resolve(cleaned);
  return resolved.toLowerCase().startsWith(sessionsRoot.toLowerCase()) &&
    resolved.toLowerCase().endsWith('.jsonl')
    ? resolved
    : '';
}

export async function resolveThreadContext({ codexHome, title } = {}) {
  const clean = typeof title === 'string' ? title.trim() : '';
  if (!clean || !codexHome) return null;
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  let db;
  try {
    db = await openDatabase(dbPath, { readOnly: true });
    let row = db.prepare(
      "SELECT id, model, rollout_path FROM threads WHERE archived = 0 AND (name = ? OR ((name IS NULL OR name = '') AND title = ?)) ORDER BY updated_at DESC LIMIT 1",
    ).get(clean, clean) || null;

    if (!row && (clean.endsWith('…') || clean.endsWith('...'))) {
      const prefix = clean.replace(/(?:…|\.{3})+$/, '').trim();
      if (prefix.length >= 6) {
        const likePattern = prefix.replace(/[\\%_]/g, '\\$&') + '%';
        row = db.prepare(
          "SELECT id, model, rollout_path FROM threads WHERE archived = 0 AND (name LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT 1",
        ).get(likePattern, likePattern) || null;
      }
    }
    if (!row || !row.id) return null;

    let children = [];
    try {
      const childRows = db.prepare(
        'SELECT id, model, rollout_path FROM threads WHERE archived = 0 AND attached_thread_parent_id = ?',
      ).all(row.id);
      children = childRows
        .filter(c => c && c.id)
        .map(c => ({
          id: String(c.id),
          model: shortModelName(c.model || ''),
          rolloutPath: safeSessionPath(codexHome, c.rollout_path),
        }));
    } catch {
      children = [];
    }

    return {
      id: String(row.id),
      model: shortModelName(row.model || ''),
      rolloutPath: safeSessionPath(codexHome, row.rollout_path),
      children,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

async function readRolloutActivity(rolloutPath, fallbackModel, threadId, now, maxAgeMs) {
  if (!rolloutPath) return null;
  let info;
  try { info = await stat(rolloutPath); }
  catch { return null; }
  if (!info.isFile() || now - info.mtimeMs > maxAgeMs) return null;

  let fh;
  let text = '';
  try {
    const readLen = Math.min(info.size, TAIL_BYTES);
    const startPos = Math.max(0, info.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    fh = await open(rolloutPath, 'r');
    const { bytesRead } = await fh.read(buf, 0, readLen, startPos);
    text = buf.subarray(0, bytesRead).toString('utf8');
    if (startPos > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }

  const parsed = parseTailActivity(text, fallbackModel, info.mtimeMs);
  if (!parsed || now - parsed.lastEventAt > maxAgeMs) return null;
  return { ...parsed, threadId: threadId || '' };
}

export async function readThreadActivity({ codexHome, title, threadContext, now = Date.now(), maxAgeMs = 180_000 } = {}) {
  const ctx = threadContext || await resolveThreadContext({ codexHome, title });
  if (!ctx) return [];

  const targets = [
    { id: ctx.id, model: ctx.model, rolloutPath: ctx.rolloutPath },
    ...(Array.isArray(ctx.children) ? ctx.children : []),
  ];
  const activeList = [];
  for (const item of targets) {
    const parsed = await readRolloutActivity(item.rolloutPath, item.model, item.id, now, maxAgeMs);
    if (parsed) activeList.push(parsed);
  }
  activeList.sort((a, b) => b.lastEventAt - a.lastEventAt);
  return activeList;
}

export async function readActiveCodexActivity({ codexHome, title, now = Date.now(), maxAgeMs = 180_000 } = {}) {
  if (typeof title === 'string' && title.trim()) {
    return readThreadActivity({ codexHome, title, now, maxAgeMs });
  }
  if (!codexHome) return [];
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  let rows = [];
  let db;
  try {
    db = await openDatabase(dbPath, { readOnly: true });
    rows = db.prepare(
      'SELECT id, title, model, rollout_path, updated_at FROM threads WHERE archived = 0 ORDER BY updated_at DESC LIMIT 6',
    ).all();
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }

  const activeList = [];
  for (const row of rows) {
    const rolloutPath = stripExtendedPrefix(row?.rollout_path);
    const parsed = await readRolloutActivity(rolloutPath, row?.model || '', row?.id || '', now, maxAgeMs);
    if (parsed) activeList.push(parsed);
  }

  activeList.sort((a, b) => b.lastEventAt - a.lastEventAt);
  return activeList;
}

const JSONL_LABELS = {
  thinking: '思考中',
  tool: '执行工具',
  requesting: '正在请求',
};

export function mergeLiveActivity({
  relayInFlight = [],
  jsonlActive = [],
  lastCompleted = null,
  threadId = '',
  childThreadIds = [],
  threadModel = '',
  domRunning = null,
  now = Date.now(),
} = {}) {
  const allowedIds = new Set([threadId, ...(Array.isArray(childThreadIds) ? childThreadIds : [])].filter(Boolean));
  const normThreadModel = shortModelName(threadModel);
  const liveJsonl = Array.isArray(jsonlActive) ? jsonlActive : [];

  const matchesCompleted =
    lastCompleted &&
    Number.isFinite(lastCompleted.endedAt) &&
    now - lastCompleted.endedAt <= COMPLETED_TTL_MS &&
    (
      (allowedIds.size > 0 && Boolean(lastCompleted.sessionId) && allowedIds.has(lastCompleted.sessionId)) ||
      (!lastCompleted.sessionId && allowedIds.size === 0 && domRunning === false)
    );

  // Strict idle guard: when the open conversation's composer shows Send (not Stop),
  // never show any active/in-flight state from background or stale turns.
  if (domRunning === false) {
    if (matchesCompleted) {
      return {
        phase: 'done',
        label: '已完成',
        model: shortModelName(lastCompleted.model),
        startedAt: lastCompleted.startedAt,
        durationSec: lastCompleted.durationSec,
        tokens: lastCompleted.tokens || 0,
        outputTokens: lastCompleted.outputTokens || 0,
        approxTokens: Boolean(lastCompleted.approxTokens),
        extra: 0,
      };
    }
    return null;
  }

  const liveRelay = Array.isArray(relayInFlight)
    ? relayInFlight.filter(item => {
        if (!item || !Number.isFinite(item.startedAt) || now - item.startedAt > RELAY_MAX_AGE_MS) return false;
        if (item.sessionId) {
          if (allowedIds.size > 0) return allowedIds.has(item.sessionId);
          return domRunning === true;
        }
        // Untagged relay request: only show if this conversation is active AND model matches.
        if (domRunning !== true && liveJsonl.length === 0) return false;
        const itemModel = shortModelName(item.model);
        if (normThreadModel && itemModel && itemModel !== normThreadModel) return false;
        return true;
      })
    : [];

  if (liveRelay.length > 0) {
    liveRelay.sort((a, b) => a.startedAt - b.startedAt);
    const primary = liveRelay[0];
    const phase = primary.phase === 'streaming' ? 'streaming' : 'requesting';
    const label = phase === 'streaming' ? '正在生成' : '正在请求';
    const model = shortModelName(primary.model) || shortModelName(liveJsonl[0]?.model) || normThreadModel || '';
    const extra = Math.max(0, Math.max(liveRelay.length, liveJsonl.length) - 1);

    let tokens = 0;
    let approxTokens = false;
    if (primary.totalTokens > 0) {
      tokens = primary.totalTokens;
    } else if (primary.outputTokens > 0) {
      tokens = primary.outputTokens;
    } else if (primary.estOutputTokens > 0) {
      tokens = primary.estOutputTokens;
      approxTokens = true;
    } else if (liveJsonl[0]?.tokens > 0) {
      tokens = liveJsonl[0].tokens;
    }

    return {
      phase,
      label,
      model,
      startedAt: primary.startedAt,
      tokens,
      approxTokens,
      extra,
    };
  }

  if (liveJsonl.length > 0) {
    const primary = liveJsonl[0];
    const phase = primary.phase === 'thinking' || primary.phase === 'tool' ? primary.phase : 'requesting';
    return {
      phase,
      label: JSONL_LABELS[phase],
      model: shortModelName(primary.model) || normThreadModel,
      startedAt: primary.startedAt,
      tokens: primary.tokens || 0,
      approxTokens: false,
      extra: Math.max(0, liveJsonl.length - 1),
    };
  }

  if (matchesCompleted) {
    return {
      phase: 'done',
      label: '已完成',
      model: shortModelName(lastCompleted.model),
      startedAt: lastCompleted.startedAt,
      durationSec: lastCompleted.durationSec,
      tokens: lastCompleted.tokens || 0,
      outputTokens: lastCompleted.outputTokens || 0,
      approxTokens: Boolean(lastCompleted.approxTokens),
      extra: 0,
    };
  }

  return null;
}
