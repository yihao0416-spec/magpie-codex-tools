import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const runtimeFile = fileURLToPath(new URL('./cdp-runtime.js', import.meta.url));
let cachedExe = null;

export async function findCodexExecutable({ force = false } = {}) {
  if (cachedExe && !force && existsSync(cachedExe)) return cachedExe;
  if (process.platform === 'win32') {
    try {
      const { stdout } = await exec(
        'powershell.exe',
        ['-NoProfile', '-Command', "(Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1 -ExpandProperty InstallLocation)"],
        { windowsHide: true, timeout: 6000 },
      );
      const loc = stdout.trim();
      if (loc) {
        const candidate = path.join(loc, 'app', 'ChatGPT.exe');
        if (existsSync(candidate)) {
          cachedExe = candidate;
          return candidate;
        }
      }
    } catch {}
    const localApp = process.env.LOCALAPPDATA || '';
    if (localApp) {
      for (const rel of [['Programs', 'Codex', 'Codex.exe'], ['Programs', 'ChatGPT', 'ChatGPT.exe']]) {
        const candidate = path.join(localApp, ...rel);
        if (existsSync(candidate)) {
          cachedExe = candidate;
          return candidate;
        }
      }
    }
  }
  return null;
}

export async function getRuntimeSource() {
  return readFile(runtimeFile, 'utf8');
}

export async function listCdpTargets(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    return list.filter(t => t?.type === 'page' && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools://'));
  } catch {
    return [];
  }
}

export async function listCodexProcessPids() {
  const pids = new Set();
  if (process.platform !== 'win32') return pids;
  try {
    const { stdout } = await exec(
      'tasklist',
      ['/FI', 'IMAGENAME eq ChatGPT.exe', '/FO', 'CSV', '/NH'],
      { windowsHide: true, timeout: 2500 },
    );
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^"ChatGPT\.exe","(\d+)"/i.exec(line.trim());
      if (match) pids.add(Number(match[1]));
    }
  } catch {}
  return pids;
}

export async function findNormalCodexMainProcess() {
  if (process.platform !== 'win32') return null;
  try {
    const script = [
      "$items = @(Get-CimInstance Win32_Process -Filter \"Name='ChatGPT.exe'\" -ErrorAction SilentlyContinue | ForEach-Object {",
      "  [pscustomobject]@{ pid = [int]$_.ProcessId; cmd = [string]$_.CommandLine; exe = [string]$_.ExecutablePath; created = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' } }",
      "})",
      'ConvertTo-Json -InputObject $items -Compress',
    ].join('\n');
    const { stdout } = await exec(
      'powershell.exe',
      ['-NoProfile', '-Command', script],
      { windowsHide: true, timeout: 5000 },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const proc of list) {
      const pid = Number(proc?.pid);
      const cmd = String(proc?.cmd || '');
      const exe = String(proc?.exe || '');
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (cmd.includes('--type=')) continue;
      if (cmd.includes('--remote-debugging-port')) continue;
      if (cmd.toLowerCase().includes('codex-instances')) continue;
      const isCodex = /OpenAI\.Codex|Codex\.exe/i.test(exe) || /OpenAI\.Codex|Codex\.exe/i.test(cmd);
      if (!isCodex) continue;
      const createdAtMs = proc.created ? Date.parse(proc.created) : 0;
      return { pid, createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0 };
    }
  } catch {}
  return null;
}

export async function terminateProcessAndWait(pid, timeoutMs = 4500) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return false;
  const pidStr = String(pid);
  try {
    await exec('taskkill', ['/PID', pidStr, '/T'], { windowsHide: true, timeout: 3000 });
  } catch {}

  const softDeadline = Date.now() + Math.min(2000, timeoutMs);
  while (Date.now() < softDeadline) {
    const alive = await listCodexProcessPids();
    if (!alive.has(pid)) return true;
    await new Promise(r => setTimeout(r, 200));
  }

  try {
    await exec('taskkill', ['/PID', pidStr, '/T', '/F'], { windowsHide: true, timeout: 3000 });
  } catch {}

  const hardDeadline = Date.now() + Math.max(500, timeoutMs - 2000);
  while (Date.now() < hardDeadline) {
    const alive = await listCodexProcessPids();
    if (!alive.has(pid)) return true;
    await new Promise(r => setTimeout(r, 150));
  }
  return !(await listCodexProcessPids()).has(pid);
}

export class CdpBridge {
  constructor(wsUrl, { onHostEvent, onClose } = {}) {
    this.wsUrl = wsUrl;
    this.onHostEvent = onHostEvent;
    this.onClose = onClose;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connected = false;
  }

  async connect(initialState) {
    const source = await getRuntimeSource();
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const onOpen = () => { this.connected = true; resolve(); };
      const onError = err => { reject(err instanceof Error ? err : new Error('CDP 连接失败')); };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
      ws.addEventListener('close', () => {
        this.connected = false;
        for (const p of this.pending.values()) p.reject(new Error('CDP 连接已关闭'));
        this.pending.clear();
        this.onClose?.();
      });
      ws.addEventListener('message', event => this.#handleMessage(event.data));
    });

    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Runtime.addBinding', { name: '__codexToolsHost' }).catch(() => {});
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => {});
    await this.send('Runtime.evaluate', { expression: source });
    if (initialState) await this.pushState(initialState);
  }

  #handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : String(raw)); }
    catch { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP 命令失败'));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__codexToolsHost') {
      try {
        const payload = JSON.parse(msg.params.payload || '{}');
        this.onHostEvent?.(payload, this);
      } catch {}
    }
  }

  send(method, params = {}) {
    if (!this.ws || !this.connected) return Promise.reject(new Error('CDP 未连接'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP 超时'));
      }, 6000);
      this.pending.set(id, {
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async pushState(state) {
    if (!this.connected) return;
    const expr = `window.__codexToolsUpdate && window.__codexToolsUpdate(${JSON.stringify(state)})`;
    await this.send('Runtime.evaluate', { expression: expr }).catch(() => {});
  }

  async pushActivity(activity) {
    if (!this.connected) return;
    const expr = `window.__codexToolsActivity && window.__codexToolsActivity(${JSON.stringify(activity)})`;
    await this.send('Runtime.evaluate', { expression: expr }).catch(() => {});
  }

  async pushStats(stats) {
    if (!this.connected) return;
    const expr = `window.__codexToolsStats && window.__codexToolsStats(${JSON.stringify(stats)})`;
    await this.send('Runtime.evaluate', { expression: expr }).catch(() => {});
  }

  async notify(text) {
    if (!this.connected) return;
    const expr = `window.__codexToolsNotify && window.__codexToolsNotify(${JSON.stringify(text)})`;
    await this.send('Runtime.evaluate', { expression: expr }).catch(() => {});
  }

  async reload() {
    if (!this.connected) return;
    await this.send('Page.reload', { ignoreCache: false }).catch(() => {});
  }

  async close() {
    if (this.connected) {
      await this.send('Runtime.evaluate', { expression: 'window.__codexToolsTeardown && window.__codexToolsTeardown()' }).catch(() => {});
    }
    try { this.ws?.close(); } catch {}
    this.connected = false;
  }
}
