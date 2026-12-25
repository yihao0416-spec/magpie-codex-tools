import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const runtimeFile = fileURLToPath(new URL('./cdp-runtime.js', import.meta.url));
let cachedDesktop = null;

function targetExists(target) {
  try {
    accessSync(target, constants.F_OK);
    return true;
  } catch {}
  try {
    lstatSync(target);
    return true;
  } catch {}
  return false;
}

export function windowsPowerShellPath(env = process.env) {
  const root = String(env?.SystemRoot || env?.windir || 'C:\\Windows').replace(/[\\/]+$/, '');
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function windowsLocalAppData(env = process.env, homeDir = homedir()) {
  const explicit = String(env?.LOCALAPPDATA || '').trim();
  if (explicit) return explicit;
  const home = String(homeDir || '').trim();
  return home ? path.win32.join(home, 'AppData', 'Local') : '';
}

export function isProtectedWindowsAppsPath(target) {
  const normalized = String(target ?? '').replace(/\//g, '\\').toLowerCase();
  return /(?:^|\\)program files\\windowsapps(?:\\|$)/.test(normalized)
    || /(?:^|\\)windowsapps\\openai\.codex_[^\\]+(?:\\|$)/.test(normalized);
}

export function assertSupportedCodexLaunchTarget(exe) {
  const target = typeof exe === 'string' ? exe.trim() : '';
  if (!target) throw new Error('未找到 Codex 启动入口。');
  if (isProtectedWindowsAppsPath(target)) {
    throw new Error('拒绝直接启动受保护的 WindowsApps 安装路径，请使用官方执行别名。');
  }
  return target;
}

export function isSafeExecutionAlias(alias) {
  if (typeof alias !== 'string' || !alias || alias !== alias.trim()) return false;
  if (alias === '.' || alias === '..') return false;
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(alias)) return false;
  if (path.win32.basename(alias) !== alias) return false;
  return /\.exe$/i.test(alias);
}

export function isAuxiliaryExecutionAlias(alias) {
  return /(?:^|[-_.])(?:skydive|chrome|native[-_.]?host|command[-_.]?runner|sandbox|crash(?:pad)?|updater)(?:[-_.]|$)/i.test(String(alias ?? ''));
}

export function isMainCodexExecutable(value) {
  const normalized = String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
  return /^app\/(?:chatgpt|codex)\.exe$/.test(normalized);
}

export function buildAppxDiscoveryScript() {
  return [
    '$ErrorActionPreference = "Stop"',
    '$ProgressPreference = "SilentlyContinue"',
    '$pkg = Get-AppxPackage -Name "OpenAI.Codex" | Select-Object -First 1',
    'if ($null -eq $pkg) { Write-Output "null"; exit 0 }',
    '$package = @{ version = [string]$pkg.Version; aliases = $null }',
    '$manifest = $null',
    'try {',
    '  $manifestPath = Join-Path $pkg.InstallLocation "AppxManifest.xml"',
    '  if (Test-Path -LiteralPath $manifestPath) { [xml]$manifest = Get-Content -LiteralPath $manifestPath -Raw }',
    '} catch { $manifest = $null }',
    'if ($null -eq $manifest) {',
    '  try { $manifest = Get-AppxPackageManifest -Package $pkg.PackageFullName } catch {}',
    '}',
    'if ($null -eq $manifest) { ConvertTo-Json -InputObject $package -Compress; exit 0 }',
    '$records = @()',
    'foreach ($app in @($manifest.SelectNodes("//*[local-name()=\'Application\']"))) {',
    '  $appExe = [string]$app.GetAttribute("Executable")',
    '  $appId = [string]$app.GetAttribute("Id")',
    '  $listEntry = ""',
    '  foreach ($vis in @($app.SelectNodes("./*[local-name()=\'VisualElements\']"))) { $listEntry = [string]$vis.GetAttribute("AppListEntry"); break }',
    '  foreach ($ext in @($app.SelectNodes(".//*[local-name()=\'Extension\']"))) {',
    '    $category = [string]$ext.GetAttribute("Category")',
    '    if ($category -ne "windows.appExecutionAlias") { continue }',
    '    $extExe = [string]$ext.GetAttribute("Executable")',
    '    $effectiveExe = $appExe',
    '    if ($extExe) { $effectiveExe = $extExe }',
    '    foreach ($node in @($ext.SelectNodes(".//*[local-name()=\'ExecutionAlias\']"))) {',
    '      $alias = [string]$node.GetAttribute("Alias")',
    '      if (-not $alias) { continue }',
    '      $records += [pscustomobject]@{',
    '        applicationId = $appId',
    '        appListEntry = $listEntry',
    '        appExecutable = $appExe',
    '        extensionExecutable = $extExe',
    '        effectiveExecutable = $effectiveExe',
    '        category = $category',
    '        alias = $alias',
    '      }',
    '    }',
    '  }',
    '}',
    '$package.aliases = $records',
    'ConvertTo-Json -InputObject $package -Depth 5 -Compress',
  ].join('\n');
}

export function parseAppxDiscoveryOutput(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) return null;
  const parsed = JSON.parse(text);
  if (typeof parsed?.version !== 'string') return null;
  return { version: parsed.version, aliases: Array.isArray(parsed.aliases) ? parsed.aliases : null };
}

function isMainExecutionAlias(record) {
  const alias = record?.alias;
  const executable = record?.effectiveExecutable ?? record?.extensionExecutable ?? record?.appExecutable ?? record?.executable;
  return isSafeExecutionAlias(alias) && !isAuxiliaryExecutionAlias(alias) && isMainCodexExecutable(executable);
}

function executionAliasRank(record) {
  let rank = 0;
  if (String(record?.applicationId ?? '').toLowerCase() === 'app') rank += 100;
  if (String(record?.appListEntry ?? '').toLowerCase() !== 'none') rank += 20;
  const alias = String(record?.alias ?? '').toLowerCase();
  if (alias.includes('desktop')) rank += 10;
  if (/codex|chatgpt/.test(alias)) rank += 5;
  return rank;
}

export function selectCodexExecutionAlias(records, { localAppData = windowsLocalAppData(), exists = targetExists } = {}) {
  if (!localAppData || !Array.isArray(records)) return null;
  const candidates = new Map();
  for (const record of records) {
    if (!isMainExecutionAlias(record)) continue;
    const { alias } = record;
    const candidate = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', alias);
    if (isProtectedWindowsAppsPath(candidate)) continue;
    if (!exists(candidate)) continue;
    const key = candidate.toLowerCase();
    const rank = executionAliasRank(record);
    const previous = candidates.get(key);
    if (!previous || rank > previous.rank) {
      candidates.set(key, { path: candidate, alias, rank });
    }
  }
  const list = [...candidates.values()].sort((a, b) => b.rank - a.rank || a.alias.localeCompare(b.alias));
  return list.length ? list[0].path : null;
}

export async function findCodexDesktop({ force = false, deps = {} } = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return { executable: null, appxPackage: null };
  const env = deps.env ?? process.env;
  const homeDir = typeof deps.homedir === 'function' ? deps.homedir() : (deps.homedir ?? homedir());
  const exists = deps.existsSync ?? targetExists;
  const runPowerShell = deps.runPowerShell ?? (async script => {
    const { stdout } = await exec(
      windowsPowerShellPath(env),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 8000 },
    );
    return stdout;
  });
  const localAppData = windowsLocalAppData(env, homeDir);

  if (!force && cachedDesktop && exists(cachedDesktop.executable)) return cachedDesktop;
  cachedDesktop = null;

  let registration = null;
  try {
    registration = parseAppxDiscoveryOutput(await runPowerShell(buildAppxDiscoveryScript(), windowsPowerShellPath(env)));
  } catch {}
  const appxPackage = registration && {
    version: registration.version,
    hasLaunchAlias: registration.aliases?.some(isMainExecutionAlias) ?? null,
  };
  let executable = selectCodexExecutionAlias(registration?.aliases, { localAppData, exists });

  if (!executable && localAppData) {
    for (const rel of [['Programs', 'Codex', 'Codex.exe'], ['Programs', 'ChatGPT', 'ChatGPT.exe']]) {
      const candidate = path.win32.join(localAppData, ...rel);
      if (!isProtectedWindowsAppsPath(candidate) && exists(candidate)) {
        executable = candidate;
        break;
      }
    }
  }
  const desktop = { executable, appxPackage };
  if (executable) cachedDesktop = desktop;
  return desktop;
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
      windowsPowerShellPath(process.env),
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

export function buildExplorerLaunchScript({ exe, args = [], cwd = '', show = 1 } = {}) {
  const target = assertSupportedCodexLaunchTarget(exe);
  const argsStr = args.map(quoteWinArg).join(' ');
  const workDir = cwd || path.dirname(target);
  const showWindow = Number.isInteger(show) ? Math.min(10, Math.max(0, show)) : 1;
  return [
    '$ErrorActionPreference = "Stop"',
    '$sw = New-Object -ComObject Shell.Application',
    '$hwnd = 0',
    '$desktop = $sw.Windows().FindWindowSW(0, $null, 8, [ref]$hwnd, 1)',
    'if (-not $desktop -or -not $desktop.Document -or -not $desktop.Document.Application) { throw "Explorer desktop COM unavailable" }',
    `$desktop.Document.Application.ShellExecute(${psSingleQuote(target)}, ${psSingleQuote(argsStr)}, ${psSingleQuote(workDir)}, 'open', ${showWindow})`,
  ].join('\n');
}

export function buildLaunchHelperScript({ exe, args = [], cwd = '', envOverrides = null, resultPath = '' } = {}) {
  const target = assertSupportedCodexLaunchTarget(exe);
  const argsStr = args.map(quoteWinArg).join(' ');
  const workDir = cwd || path.dirname(target);
  const entries = envOverrides && typeof envOverrides === 'object'
    ? Object.entries(envOverrides).filter(([k, v]) => typeof k === 'string' && k && v !== undefined && v !== null)
    : [];
  const lines = [
    '$ErrorActionPreference = "Stop"',
    `$resultPath = ${psSingleQuote(resultPath)}`,
    'try {',
    '  $psi = New-Object System.Diagnostics.ProcessStartInfo',
    `  $psi.FileName = ${psSingleQuote(target)}`,
    `  $psi.Arguments = ${psSingleQuote(argsStr)}`,
    `  $psi.WorkingDirectory = ${psSingleQuote(workDir)}`,
    '  $psi.UseShellExecute = $false',
  ];
  for (const [k, v] of entries) {
    lines.push(`  $psi.EnvironmentVariables[${psSingleQuote(k)}] = ${psSingleQuote(String(v))}`);
  }
  lines.push(
    '  $proc = [System.Diagnostics.Process]::Start($psi)',
    '  if ($null -eq $proc) { throw "Codex process did not start" }',
    '  $json = [pscustomobject]@{ ok = $true; pid = [int]$proc.Id; error = "" } | ConvertTo-Json -Compress',
    '} catch {',
    '  $json = [pscustomobject]@{ ok = $false; pid = 0; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress',
    '}',
    'if ($resultPath) { [System.IO.File]::WriteAllText($resultPath, $json, (New-Object System.Text.UTF8Encoding($false))) }',
  );
  return lines.join('\n');
}

export function buildWmiLaunchScript({ exe, args = [], cwd = '', envOverrides = null } = {}) {
  const target = assertSupportedCodexLaunchTarget(exe);
  const commandLine = [quoteWinArg(target), ...args.map(quoteWinArg)].join(' ');
  const workDir = cwd || path.dirname(target);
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

async function waitForLaunchResult(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return null;
}

// Launch Codex outside magpie-bun.exe's Windows Job Object so Magpie restarts,
// updates, and plugin reloads never kill active Codex sessions.
export async function launchCodexOutOfProcess({ exe, args = [], cwd = '', envOverrides = null } = {}) {
  const target = assertSupportedCodexLaunchTarget(exe);
  const workDir = cwd || path.dirname(target);
  if (process.platform === 'win32') {
    let explorerError = null;
    const helperDir = await mkdtemp(path.join(tmpdir(), 'magpie-codex-launch-'));
    const helperPath = path.join(helperDir, 'launch-' + randomUUID() + '.ps1');
    const resultPath = path.join(helperDir, 'result-' + randomUUID() + '.json');
    const powershellExe = windowsPowerShellPath(process.env);
    try {
      await writeFile(helperPath, '\uFEFF' + buildLaunchHelperScript({ exe: target, args, cwd: workDir, envOverrides, resultPath }), 'utf8');
      try {
        await exec(
          powershellExe,
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            buildExplorerLaunchScript({
              exe: powershellExe,
              args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', helperPath],
              cwd: helperDir,
              show: 0,
            }),
          ],
          { windowsHide: true, timeout: 10000 },
        );
      } catch (err) {
        explorerError = err;
      }
      if (!explorerError) {
        const result = await waitForLaunchResult(resultPath, 10000);
        if (result?.ok) {
          const pid = Number(result.pid);
          return { method: 'explorer-helper', pid: Number.isInteger(pid) && pid > 0 ? pid : 0 };
        }
        explorerError = new Error(result?.error || '启动辅助进程未返回结果');
      }
    } finally {
      await rm(helperDir, { recursive: true, force: true }).catch(() => {});
    }

    try {
      const { stdout } = await exec(
        powershellExe,
        ['-NoProfile', '-NonInteractive', '-Command', buildWmiLaunchScript({ exe: target, args, cwd: workDir, envOverrides })],
        { windowsHide: true, timeout: 10000 },
      );
      const pid = Number(String(stdout || '').trim());
      return { method: 'wmi', pid: Number.isInteger(pid) && pid > 0 ? pid : 0 };
    } catch (err) {
      const detail = explorerError?.message || err?.message || '未知错误';
      throw new Error(`Codex 启动失败：${detail}`);
    }
  }

  const child = spawn(target, args, {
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
