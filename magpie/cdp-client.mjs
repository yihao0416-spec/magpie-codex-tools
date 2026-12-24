import { execFile, spawn } from 'node:child_process';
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

export function quoteWinArg(arg) {
  const s = String(arg ?? '');
  if (!s.length) return '""';
  if (!/[\s"]/.test(s)) return s;
  let out = '"';
  let bs = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      bs += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(bs * 2 + 1) + '"';
      bs = 0;
    } else {
      out += '\\'.repeat(bs) + ch;
      bs = 0;
    }
  }
  out += '\\'.repeat(bs * 2) + '"';
  return out;
}

export function psSingleQuote(value) {
  return "'" + String(value ?? '').replace(/'/g, "''") + "'";
}

export function buildExplorerLaunchScript({ exe, args = [], cwd = '' } = {}) {
  const argsStr = args.map(quoteWinArg).join(' ');
  const workDir = cwd || path.dirname(String(exe || ''));
  return [
    '$ErrorActionPreference = "Stop"',
    '$sw = New-Object -ComObject Shell.Application',
    '$hwnd = 0',
    '$desktop = $sw.Windows().FindWindowSW(0, $null, 8, [ref]$hwnd, 1)',
    'if (-not $desktop -or -not $desktop.Document -or -not $desktop.Document.Application) { throw "Explorer desktop COM unavailable" }',
    `$desktop.Document.Application.ShellExecute(${psSingleQuote(exe)}, ${psSingleQuote(argsStr)}, ${psSingleQuote(workDir)}, 'open', 1)`,
  ].join('\n');
}

export function buildWmiLaunchScript({ exe, args = [], cwd = '', envOverrides = null } = {}) {
  const commandLine = [quoteWinArg(exe), ...args.map(quoteWinArg)].join(' ');
  const workDir = cwd || path.dirname(String(exe || ''));
  const entries = envOverrides && typeof envOverrides === 'object'
    ? Object.entries(envOverrides).filter(([k, v]) => typeof k === 'string' && k && v !== undefined && v !== null)
    : [];
  const lines = [
    '$ErrorActionPreference = "Stop"',
    `$params = @{ CommandLine = ${psSingleQuote(commandLine)}; CurrentDirectory = ${psSingleQuote(workDir)} }`,
  ];
  if (entries.length > 0) {
    lines.push('$envMap = New-Object System.Collections.Hashtable([System.StringComparer]::OrdinalIgnoreCase)');
    lines.push('Get-ChildItem Env: | ForEach-Object { $envMap[$_.Name] = $_.Value }');
    for (const [k, v] of entries) {
      lines.push(`$envMap[${psSingleQuote(k)}] = ${psSingleQuote(String(v))}`);
    }
    lines.push('$envList = [string[]]@($envMap.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" })');
    lines.push('$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]1; EnvironmentVariables = $envList } -ClientOnly');
  } else {
    lines.push('$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]1 } -ClientOnly');
  }
  lines.push('$params.ProcessStartupInformation = $startup');
  lines.push('$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments $params');
  lines.push('if ($res.ReturnValue -ne 0) { throw ("WMI Create failed: " + $res.ReturnValue) }');
  lines.push('Write-Output $res.ProcessId');
  return lines.join('\n');
}

// Launch Codex outside magpie-bun.exe's Windows Job Object so Magpie restarts,
// updates, and plugin reloads never kill active Codex sessions.
export async function launchCodexOutOfProcess({ exe, args = [], cwd = '', envOverrides = null } = {}) {
  const workDir = cwd || path.dirname(String(exe || ''));
  const hasEnv = Boolean(envOverrides && typeof envOverrides === 'object' && Object.keys(envOverrides).length > 0);
  if (process.platform === 'win32') {
    if (!hasEnv) {
      try {
        await exec(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', buildExplorerLaunchScript({ exe, args, cwd: workDir })],
          { windowsHide: true, timeout: 10000 },
        );
        return { method: 'explorer', pid: 0 };
      } catch {}
    }
    try {
      const { stdout } = await exec(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', buildWmiLaunchScript({ exe, args, cwd: workDir, envOverrides })],
        { windowsHide: true, timeout: 10000 },
      );
      const pid = Number(String(stdout || '').trim());
      return { method: 'wmi', pid: Number.isInteger(pid) && pid > 0 ? pid : 0 };
    } catch {}
  }

  const child = spawn(exe, args, {
    cwd: workDir,
    env: { ...process.env, ...(envOverrides || {}) },
    detached: true,
    windowsHide: false,
    stdio: 'ignore',
  });
  child.unref?.();
  return { method: 'detached', pid: Number(child.pid) || 0, child };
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

  async reinject(state) {
    if (!this.connected) return;
    const source = await getRuntimeSource();
    await this.send('Runtime.addBinding', { name: '__codexToolsHost' }).catch(() => {});
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => {});
    await this.send('Runtime.evaluate', { expression: source });
    if (state) await this.pushState(state);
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

  async pushOverview(overview) {
    if (!this.connected) return;
    const expr = `window.__codexToolsOverview && window.__codexToolsOverview(${JSON.stringify(overview)})`;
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
