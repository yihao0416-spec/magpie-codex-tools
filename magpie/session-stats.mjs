import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { openDatabase } from './sqlite.mjs';

const CHUNK_SIZE = 65536;
const MAX_CARRY_BYTES = 2 * 1024 * 1024;
const LOOKUP_TTL_MS = 3000;

function stripExtendedPrefix(filePath) {
  return typeof filePath === 'string' && filePath.startsWith('\\\\?\\') ? filePath.slice(4) : filePath;
}

function safeCount(obj, key) {
  if (!obj || typeof obj !== 'object') return null;
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : null;
}

function parseTimestampMs(raw) {
  if (typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function createAccumulator() {
  return {
    turns: 0,
    steps: 0,
    sawUsageRecord: false,
    genStartMs: null,
    reqStartMs: null,
    toolStartMs: null,
    recordedTtftForStep: false,
    speedWindow: [],
    speed: null,
    modelTimeSec: 0,
    toolTimeSec: 0,
    ttftSumSec: 0,
    ttftCount: 0,
    totalTokens: null,
    inputTokens: null,
    cachedReadTokens: null,
    outputTokens: null,
    reasoningOutputTokens: null,
    lastStepTotalTokens: null,
    contextUsedTokens: null,
    contextInputTokens: null,
    contextWindowTokens: null,
    systemChars: 0,
    toolChars: 0,
    messageChars: 0,
    hasData: false,
  };
}

function recordSpeedSample(acc, outputTokens, tsMs) {
  if (tsMs === null || outputTokens === null) return;
  let startMs = null;
  if (acc.genStartMs !== null && (tsMs - acc.genStartMs) / 1000 >= 0.3) {
    startMs = acc.genStartMs;
  } else if (acc.reqStartMs !== null) {
    startMs = acc.reqStartMs;
  }

  if (acc.reqStartMs !== null) {
    const stepSec = (tsMs - acc.reqStartMs) / 1000;
    if (stepSec >= 0.1 && stepSec <= 600) {
      acc.modelTimeSec += stepSec;
    }
  }

  acc.genStartMs = null;
  acc.reqStartMs = null;
  acc.recordedTtftForStep = false;

  if (startMs === null) return;
  const dt = (tsMs - startMs) / 1000;
  if (outputTokens < 40 || dt < 0.3 || dt > 300) return;
  const rate = outputTokens / dt;
  if (rate < 3.0 || rate > 2500.0) return;

  acc.speedWindow.push({ tokens: outputTokens, seconds: dt });
  while (acc.speedWindow.length > 4) acc.speedWindow.shift();

  let sumTokens = 0;
  let sumSec = 0;
  for (const s of acc.speedWindow) {
    sumTokens += s.tokens;
    sumSec += s.seconds;
  }
  if (sumSec > 0) {
    acc.speed = Math.min(2500, Math.max(1, sumTokens / sumSec));
  }
}

function recordTtft(acc, tsMs) {
  if (acc.recordedTtftForStep || acc.reqStartMs === null || tsMs === null) return;
  const dt = (tsMs - acc.reqStartMs) / 1000;
  if (dt >= 0.05 && dt <= 120) {
    acc.ttftSumSec += dt;
    acc.ttftCount += 1;
    acc.recordedTtftForStep = true;
  }
}

function processLine(acc, rawLine) {
  const line = rawLine.trim();
  if (!line || line[0] !== '{') return;

  const isCharRelevant =
    line.includes('"session_meta"') ||
    line.includes('"turn_context"') ||
    line.includes('"configuration_update"') ||
    line.includes('"custom_tool_call"') ||
    line.includes('"function_call"') ||
    line.includes('"message"');
  const isEventRelevant =
    line.includes('"task_started"') ||
    line.includes('"token_count"') ||
    line.includes('"token_usage_record"') ||
    line.includes('"custom_tool_call_output"') ||
    line.includes('"function_call_output"') ||
    line.includes('"reasoning"');
  if (!isCharRelevant && !isEventRelevant) return;

  let root;
  try { root = JSON.parse(line); }
  catch { return; }

  const rootType = root?.type;
  const tsMs = parseTimestampMs(root?.timestamp);

  if (rootType === 'session_meta' || rootType === 'turn_context') {
    acc.systemChars += line.length;
    return;
  }

  if (rootType === 'token_usage_record') {
    acc.sawUsageRecord = true;
    const recPayload = root?.payload && typeof root.payload === 'object' ? root.payload : null;
    if (recPayload) {
      let outTok = safeCount(recPayload.usage, 'output_tokens');
      if (outTok === null) outTok = safeCount(recPayload.last_token_usage, 'output_tokens');
      recordSpeedSample(acc, outTok, tsMs);
    }
    return;
  }

  const payload = root?.payload && typeof root.payload === 'object' ? root.payload : null;
  if (!payload) return;
  const pType = payload.type;

  if (rootType === 'event_msg') {
    if (pType === 'task_started') {
      acc.turns += 1;
      acc.reqStartMs = tsMs;
      acc.genStartMs = null;
      acc.recordedTtftForStep = false;
    } else if (pType === 'token_count' && payload.info && typeof payload.info === 'object') {
      const info = payload.info;
      const total = info.total_token_usage;
      const nextTotal = total && typeof total === 'object' ? safeCount(total, 'total_tokens') : null;
      const isDuplicateStep = nextTotal !== null &&
        acc.lastStepTotalTokens !== null &&
        nextTotal === acc.lastStepTotalTokens;
      if (!isDuplicateStep) {
        acc.steps += 1;
        if (nextTotal !== null) acc.lastStepTotalTokens = nextTotal;
      }
      if (total && typeof total === 'object') {
        acc.totalTokens = nextTotal;
        acc.inputTokens = safeCount(total, 'input_tokens');
        acc.cachedReadTokens = safeCount(total, 'cached_input_tokens');
        acc.outputTokens = safeCount(total, 'output_tokens');
        acc.reasoningOutputTokens = safeCount(total, 'reasoning_output_tokens');
        acc.hasData = true;
      }
      const last = info.last_token_usage;
      if (last && typeof last === 'object') {
        acc.contextUsedTokens = safeCount(last, 'total_tokens');
        acc.contextInputTokens = safeCount(last, 'input_tokens');
        acc.contextWindowTokens = safeCount(info, 'model_context_window');
        if (!acc.sawUsageRecord && !isDuplicateStep) {
          recordSpeedSample(acc, safeCount(last, 'output_tokens'), tsMs);
        }
      }
    }
    return;
  }

  if (rootType === 'response_item') {
    if (pType === 'configuration_update') {
      acc.systemChars += line.length;
    } else if (pType === 'reasoning') {
      recordTtft(acc, tsMs);
      if (acc.genStartMs === null) acc.genStartMs = tsMs;
    } else if (pType === 'custom_tool_call' || pType === 'function_call') {
      acc.toolChars += line.length;
      recordTtft(acc, tsMs);
      if (tsMs !== null) acc.toolStartMs = tsMs;
    } else if (pType === 'custom_tool_call_output' || pType === 'function_call_output') {
      acc.toolChars += line.length;
      if (acc.toolStartMs !== null && tsMs !== null) {
        const toolSec = (tsMs - acc.toolStartMs) / 1000;
        if (toolSec >= 0.01 && toolSec <= 600) acc.toolTimeSec += toolSec;
      }
      acc.toolStartMs = null;
      acc.reqStartMs = tsMs;
      acc.genStartMs = null;
      acc.recordedTtftForStep = false;
    } else if (pType === 'message') {
      acc.messageChars += line.length;
      if (payload.role === 'user') {
        acc.reqStartMs = tsMs;
        acc.genStartMs = null;
        acc.recordedTtftForStep = false;
      } else if (payload.role === 'assistant') {
        recordTtft(acc, tsMs);
      }
    }
  }
}

function buildStats(acc, relayBreakdown = null) {
  if (!acc.hasData) return null;
  const inputTokens = acc.inputTokens ?? 0;
  const cachedReadTokens = acc.cachedReadTokens ?? 0;
  const uncachedInputTokens = Math.max(0, inputTokens - cachedReadTokens);
  const outputTokens = acc.outputTokens ?? 0;
  const totalTokens = acc.totalTokens ?? (inputTokens + outputTokens);
  const cacheHitPct = inputTokens > 0 ? Math.min(100, Math.max(0, (100 * cachedReadTokens) / inputTokens)) : null;

  const contextUsedTokens = acc.contextUsedTokens ?? 0;
  const contextInputTokens = acc.contextInputTokens ?? 0;
  const contextWindowTokens = acc.contextWindowTokens ?? 0;
  const contextPct = contextWindowTokens > 0
    ? Math.min(100, Math.max(0, (100 * contextUsedTokens) / contextWindowTokens))
    : null;

  const baseForSplit = contextInputTokens > 0 ? contextInputTokens : contextUsedTokens;
  let systemTokens = 0;
  let toolsTokens = 0;
  let messagesTokens = 0;
  let contextExact = false;

  if (relayBreakdown && typeof relayBreakdown === 'object') {
    const ins = Math.max(0, Number(relayBreakdown.instructionsBytes) || 0);
    const tls = Math.max(0, Number(relayBreakdown.toolsBytes) || 0);
    const inp = Math.max(0, Number(relayBreakdown.inputBytes) || 0);
    const sum = ins + tls + inp;
    if (sum > 0 && baseForSplit > 0) {
      systemTokens = Math.round((baseForSplit * ins) / sum);
      toolsTokens = Math.round((baseForSplit * tls) / sum);
      messagesTokens = Math.max(0, baseForSplit - systemTokens - toolsTokens);
      contextExact = true;
    }
  }

  if (!contextExact && baseForSplit > 0) {
    const sumChars = acc.systemChars + acc.toolChars + acc.messageChars;
    if (sumChars > 0) {
      systemTokens = Math.round((baseForSplit * acc.systemChars) / sumChars);
      toolsTokens = Math.round((baseForSplit * acc.toolChars) / sumChars);
      messagesTokens = Math.max(0, baseForSplit - systemTokens - toolsTokens);
    } else {
      messagesTokens = baseForSplit;
    }
  }

  const avgTtftSec = acc.ttftCount > 0 ? acc.ttftSumSec / acc.ttftCount : null;
  const turns = acc.turns === 0 && acc.steps > 0 ? 1 : acc.turns;

  return {
    turns,
    steps: acc.steps,
    speed: acc.speed,
    totalTokens,
    inputTokens,
    cachedReadTokens,
    uncachedInputTokens,
    outputTokens,
    reasoningOutputTokens: acc.reasoningOutputTokens ?? 0,
    cacheHitPct,
    contextUsedTokens,
    contextInputTokens,
    contextWindowTokens,
    contextPct,
    systemTokens,
    toolsTokens,
    messagesTokens,
    contextExact,
    modelTimeSec: acc.modelTimeSec,
    toolTimeSec: acc.toolTimeSec,
    avgTtftSec,
  };
}

export function parseSessionJsonl(text, relayBreakdown = null) {
  const acc = createAccumulator();
  if (typeof text === 'string' && text.length > 0) {
    for (const line of text.split(/\r?\n/)) {
      if (line) processLine(acc, line);
    }
  }
  return buildStats(acc, relayBreakdown);
}

export function createSessionStatsReader({ codexHome } = {}) {
  let previousTitle = '';
  let file = null;
  let nextLookupAt = 0;
  let offset = 0;
  let lastSize = -1;
  let lastMtimeMs = 0;
  let carry = Buffer.alloc(0);
  let acc = createAccumulator();
  let pending = Promise.resolve();
  let resetVersion = 0;

  function resetState() {
    resetVersion += 1;
    offset = 0;
    lastSize = -1;
    lastMtimeMs = 0;
    carry = Buffer.alloc(0);
    acc = createAccumulator();
  }

  async function findRolloutPath(title) {
    const clean = typeof title === 'string' ? title.trim() : '';
    if (!clean || !codexHome) return null;
    const dbPath = path.join(codexHome, 'state_5.sqlite');
    let db;
    try {
      db = await openDatabase(dbPath, { readOnly: true });
      const exactRow = db.prepare(
        "SELECT rollout_path FROM threads WHERE archived = 0 AND (name = ? OR ((name IS NULL OR name = '') AND title = ?)) ORDER BY updated_at DESC LIMIT 1",
      ).get(clean, clean);
      let match = exactRow?.rollout_path || null;

      if (!match && (clean.endsWith('…') || clean.endsWith('...'))) {
        const prefix = clean.replace(/(?:…|\.{3})+$/, '').trim();
        if (prefix.length >= 6) {
          const likePattern = prefix.replace(/[\\%_]/g, '\\$&') + '%';
          const likeRow = db.prepare(
            "SELECT rollout_path FROM threads WHERE archived = 0 AND (name LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\') ORDER BY updated_at DESC LIMIT 1",
          ).get(likePattern, likePattern);
          match = likeRow?.rollout_path || null;
        }
      }
      if (!match) return null;
      match = stripExtendedPrefix(match);
      const sessionsRoot = path.resolve(codexHome, 'sessions') + path.sep;
      const resolved = path.resolve(match);
      return resolved.toLowerCase().startsWith(sessionsRoot.toLowerCase()) &&
        resolved.toLowerCase().endsWith('.jsonl')
        ? resolved
        : null;
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch {}
    }
  }

  async function ingestDelta(filePath, fileSize) {
    const fh = await open(filePath, 'r');
    try {
      let cursor = Math.min(offset, fileSize);
      const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);
      while (cursor < fileSize) {
        const { bytesRead } = await fh.read(readBuf, 0, Math.min(CHUNK_SIZE, fileSize - cursor), cursor);
        if (bytesRead <= 0) break;
        const slice = readBuf.subarray(0, bytesRead);
        const combined = carry.length > 0 ? Buffer.concat([carry, slice]) : slice;

        let lineStart = 0;
        for (let i = 0; i < combined.length; i++) {
          if (combined[i] !== 0x0a) continue;
          let lineEnd = i;
          if (lineEnd > lineStart && combined[lineEnd - 1] === 0x0d) lineEnd -= 1;
          if (lineEnd > lineStart) {
            processLine(acc, combined.subarray(lineStart, lineEnd).toString('utf8'));
          }
          lineStart = i + 1;
        }

        const remaining = combined.length - lineStart;
        if (remaining > 0 && remaining <= MAX_CARRY_BYTES) {
          carry = Buffer.from(combined.subarray(lineStart));
        } else {
          carry = Buffer.alloc(0);
        }

        cursor += bytesRead;
        offset = cursor;
      }
    } finally {
      await fh.close().catch(() => {});
    }
  }

  async function readImpl(title, relayBreakdown = null) {
    const clean = typeof title === 'string' ? title.trim() : '';
    if (!clean) return null;
    const version = resetVersion;
    const now = Date.now();
    if (clean !== previousTitle || now >= nextLookupAt) {
      const match = await findRolloutPath(clean);
      if (version !== resetVersion) return null;
      if (match !== file || clean !== previousTitle) {
        resetState();
      }
      previousTitle = clean;
      file = match;
      nextLookupAt = now + LOOKUP_TTL_MS;
    }
    if (!file) return null;

    let info;
    try { info = await stat(file); }
    catch { return null; }
    if (!info.isFile()) return null;

    if (info.size < offset) {
      resetState();
    } else if (info.size === lastSize && info.mtimeMs === lastMtimeMs) {
      return buildStats(acc, relayBreakdown);
    }

    const readVersion = resetVersion;
    await ingestDelta(file, info.size);
    if (readVersion !== resetVersion) return null;
    lastSize = info.size;
    lastMtimeMs = info.mtimeMs;
    return buildStats(acc, relayBreakdown);
  }

  return {
    read(title, relayBreakdown = null) {
      const run = pending.then(() => readImpl(title, relayBreakdown));
      pending = run.catch(() => {});
      return run;
    },
    reset: resetState,
  };
}
