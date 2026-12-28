import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  assertSupportedCodexLaunchTarget,
  buildAppxDiscoveryScript,
  findCodexDesktop,
  psSingleQuote,
  windowsLocalAppData,
  windowsPowerShellPath,
} from './cdp-client.mjs';

const exec = promisify(execFile);

export const SHORTCUT_NAME = 'Codex (增强版).lnk';

function resolveShortcutDir(env = process.env) {
  const local = windowsLocalAppData(env);
  if (!local) throw new Error('无法解析 LOCALAPPDATA 目录。');
  return path.win32.join(local, 'MagpieCodexTools');
}

export function buildShortcutLauncherScript({ userDataDir, port = 9229, fallbackExe = '' } = {}) {
  const safePort = Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) < 65536 ? Number(port) : 9229;
  const safeUserData = String(userDataDir || '').trim();
  if (!safeUserData) throw new Error('快捷方式脚本需要有效的 userDataDir。');
  const safeFallback = fallbackExe ? assertSupportedCodexLaunchTarget(fallbackExe) : '';

  return [
    '$ErrorActionPreference = "Stop"',
    `$port = ${safePort}`,
    `$userDataDir = ${psSingleQuote(safeUserData)}`,
    `$fallbackExe = ${psSingleQuote(safeFallback)}`,
    '',
    '# 1) If CDP port is already listening, do not launch a duplicate window.',
    'try {',
    '  $req = [System.Net.WebRequest]::Create("http://127.0.0.1:$port/json/list")',
    '  $req.Timeout = 600',
    '  $resp = $req.GetResponse()',
    '  $resp.Close()',
    '  exit 0',
    '} catch {}',
    '',
    '# 2) Ensure isolated Chromium user-data-dir exists and seed core preferences once.',
    'if (-not (Test-Path -LiteralPath $userDataDir)) {',
    '  New-Item -ItemType Directory -Path $userDataDir -Force | Out-Null',
    '}',
    'if (-not (Test-Path -LiteralPath (Join-Path $userDataDir "Local State"))) {',
    '  $srcDir = Join-Path $env:APPDATA "Codex\\web\\Codex"',
    '  if (Test-Path -LiteralPath $srcDir) {',
    '    foreach ($rel in @("Local State", "browser-sidebar-page-states.json", "Default\\Preferences", "Default\\Local Storage", "Default\\IndexedDB")) {',
    '      $s = Join-Path $srcDir $rel',
    '      $d = Join-Path $userDataDir $rel',
    '      if (Test-Path -LiteralPath $s) {',
    '        try {',
    '          $parent = Split-Path -Parent $d',
    '          if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }',
    '          Copy-Item -LiteralPath $s -Destination $d -Recurse -Force -ErrorAction SilentlyContinue',
    '        } catch {}',
    '      }',
    '    }',
    '  }',
    '}',
    '',
    '# 3) Resolve official OpenAI.Codex AppExecutionAlias (never invoke WindowsApps directly).',
    '$exe = ""',
    'try {',
    `  $raw = & { ${buildAppxDiscoveryScript().replace(/\bexit 0\b/g, 'return')} } | Out-String`,
    '  $parsed = $raw.Trim() | ConvertFrom-Json',
    '  $items = if ($parsed -and $parsed.aliases) { @($parsed.aliases) } elseif ($parsed -is [array]) { $parsed } elseif ($parsed) { @($parsed) } else { @() }',
    '  $picked = $items | Where-Object {',
    '    $_.alias -and $_.alias -notmatch "(skydive|chrome|native[-_.]?host|command[-_.]?runner|sandbox|crash|updater)" -and',
    '    $_.effectiveExecutable -match "^app[\\\\/](chatgpt|codex)\\.exe$"',
    '  } | Sort-Object @{ Expression = { if ($_.applicationId -eq "App") { 0 } else { 1 } } }, alias | Select-Object -First 1',
    '  if ($picked) {',
    '    $cand = Join-Path $env:LOCALAPPDATA ("Microsoft\\WindowsApps\\" + $picked.alias)',
    '    if (Test-Path -LiteralPath $cand) { $exe = $cand }',
    '  }',
    '} catch {}',
    'if (-not $exe -and $fallbackExe -and (Test-Path -LiteralPath $fallbackExe) -and ($fallbackExe -notmatch "\\\\Program Files\\\\WindowsApps\\\\")) {',
    '  $exe = $fallbackExe',
    '}',
    'if (-not $exe) {',
    '  foreach ($rel in @("Programs\\Codex\\Codex.exe", "Programs\\ChatGPT\\ChatGPT.exe")) {',
    '    $cand = Join-Path $env:LOCALAPPDATA $rel',
    '    if (Test-Path -LiteralPath $cand) { $exe = $cand; break }',
    '  }',
    '}',
    'if (-not $exe) { exit 1 }',
    '',
    '# 4) Start Codex with loopback CDP debugging enabled.',
    '$psi = New-Object System.Diagnostics.ProcessStartInfo',
    '$psi.FileName = $exe',
    '$psi.Arguments = ("--user-data-dir=`"{0}`" --remote-debugging-port={1} --remote-allow-origins=*" -f $userDataDir, $port)',
    '$psi.WorkingDirectory = (Split-Path -Parent $exe)',
    '$psi.UseShellExecute = $false',
    '[void][System.Diagnostics.Process]::Start($psi)',
  ].join('\r\n');
}

export function buildHiddenVbsWrapper(ps1Path) {
  const escaped = String(ps1Path || '').replace(/"/g, '""');
  return [
    'Option Explicit',
    'Dim shell, cmd',
    'Set shell = CreateObject("WScript.Shell")',
    `cmd = "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & "${escaped}" & """"`,
    'shell.Run cmd, 0, False',
    '',
  ].join('\r\n');
}

export function buildShortcutInstallScript({
  target = 'both',
  vbsPath,
  workDir,
  iconLocation = '',
  shortcutName = SHORTCUT_NAME,
} = {}) {
  const mode = ['startmenu', 'desktop', 'both'].includes(target) ? target : 'both';
  const safeVbs = String(vbsPath || '').trim();
  const safeWork = String(workDir || path.win32.dirname(safeVbs)).trim();
  if (!safeVbs) throw new Error('快捷方式安装需要有效的 VBS 路径。');
  const safeIcon = iconLocation || '%SystemRoot%\\System32\\SHELL32.dll,21';

  return [
    '$ErrorActionPreference = "Stop"',
    `$mode = ${psSingleQuote(mode)}`,
    `$vbsPath = ${psSingleQuote(safeVbs)}`,
    `$workDir = ${psSingleQuote(safeWork)}`,
    `$shortcutName = ${psSingleQuote(shortcutName)}`,
    `$iconLoc = ${psSingleQuote(safeIcon)}`,
    '$targets = @()',
    'if ($mode -eq "startmenu" -or $mode -eq "both") { $targets += (Join-Path ([Environment]::GetFolderPath("Programs")) $shortcutName) }',
    'if ($mode -eq "desktop" -or $mode -eq "both") { $targets += (Join-Path ([Environment]::GetFolderPath("Desktop")) $shortcutName) }',
    '$shell = New-Object -ComObject WScript.Shell',
    'try {',
    '  foreach ($lnk in $targets) {',
    '    $dir = Split-Path -Parent $lnk',
    '    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    '    $sc = $shell.CreateShortcut($lnk)',
    '    $sc.TargetPath = (Join-Path $env:SystemRoot "System32\\wscript.exe")',
    '    $sc.Arguments = ("//B //NoLogo `"{0}`"" -f $vbsPath)',
    '    $sc.WorkingDirectory = $workDir',
    '    $sc.Description = "启动增强版 Codex（自动开启本机调试端口以加载 Magpie Codex Tools 外观与浮窗）"',
    '    $sc.IconLocation = $iconLoc',
    '    $sc.Save()',
    '  }',
    '} finally {',
    '  [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)',
    '}',
  ].join('\n');
}

export function buildShortcutStatusScript({ shortcutName = SHORTCUT_NAME } = {}) {
  return [
    '$ErrorActionPreference = "Stop"',
    `$name = ${psSingleQuote(shortcutName)}`,
    '$sm = Join-Path ([Environment]::GetFolderPath("Programs")) $name',
    '$dk = Join-Path ([Environment]::GetFolderPath("Desktop")) $name',
    '$out = [pscustomobject]@{',
    '  startMenu = [pscustomobject]@{ exists = [bool](Test-Path -LiteralPath $sm); path = $sm }',
    '  desktop = [pscustomobject]@{ exists = [bool](Test-Path -LiteralPath $dk); path = $dk }',
    '}',
    'ConvertTo-Json -InputObject $out -Compress',
  ].join('\n');
}

export function buildShortcutRemoveScript({ target = 'both', shortcutName = SHORTCUT_NAME } = {}) {
  const mode = ['startmenu', 'desktop', 'both'].includes(target) ? target : 'both';
  return [
    '$ErrorActionPreference = "Stop"',
    `$mode = ${psSingleQuote(mode)}`,
    `$name = ${psSingleQuote(shortcutName)}`,
    'if ($mode -eq "startmenu" -or $mode -eq "both") {',
    '  $sm = Join-Path ([Environment]::GetFolderPath("Programs")) $name',
    '  if (Test-Path -LiteralPath $sm) { Remove-Item -LiteralPath $sm -Force }',
    '}',
    'if ($mode -eq "desktop" -or $mode -eq "both") {',
    '  $dk = Join-Path ([Environment]::GetFolderPath("Desktop")) $name',
    '  if (Test-Path -LiteralPath $dk) { Remove-Item -LiteralPath $dk -Force }',
    '}',
  ].join('\n');
}

function defaultRunPs(script, env = process.env) {
  return exec(
    windowsPowerShellPath(env),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 },
  );
}

export async function getShortcutStatus({ deps = {} } = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    return {
      supported: false,
      name: SHORTCUT_NAME,
      startMenu: { exists: false, path: '' },
      desktop: { exists: false, path: '' },
    };
  }
  const runPs = deps.runPowerShell ?? (script => defaultRunPs(script, deps.env));
  const { stdout } = await runPs(buildShortcutStatusScript());
  const parsed = JSON.parse(String(stdout || '').replace(/^\uFEFF/, '').trim() || '{}');
  return {
    supported: true,
    name: SHORTCUT_NAME,
    startMenu: {
      exists: Boolean(parsed?.startMenu?.exists),
      path: String(parsed?.startMenu?.path || ''),
    },
    desktop: {
      exists: Boolean(parsed?.desktop?.exists),
      path: String(parsed?.desktop?.path || ''),
    },
  };
}

export async function installShortcut({
  target = 'both',
  userDataDir,
  port = 9229,
  deps = {},
} = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    throw new Error('增强启动快捷方式目前仅支持 Windows。');
  }
  if (!['startmenu', 'desktop', 'both'].includes(target)) {
    throw new Error('无效的快捷方式位置参数。');
  }
  const env = deps.env ?? process.env;
  const runPs = deps.runPowerShell ?? (script => defaultRunPs(script, env));
  const dir = deps.shortcutDir ?? resolveShortcutDir(env);
  const ps1Path = path.win32.join(dir, 'launch-codex-cdp.ps1');
  const vbsPath = path.win32.join(dir, 'launch-codex-cdp.vbs');
  const findDesktop = deps.findCodexDesktop ?? findCodexDesktop;
  const exe = deps.findCodexExecutable
    ? await deps.findCodexExecutable().catch(() => null)
    : ((await findDesktop().catch(() => null))?.executable || null);
  const safeFallback = exe ? assertSupportedCodexLaunchTarget(exe) : '';

  const ps1Content = '\uFEFF' + buildShortcutLauncherScript({ userDataDir, port, fallbackExe: safeFallback });
  const vbsContent = buildHiddenVbsWrapper(ps1Path);
  const write = deps.writeFile ?? writeFile;
  const makeDir = deps.mkdir ?? mkdir;
  await makeDir(dir, { recursive: true });
  await write(ps1Path, ps1Content, 'utf8');
  await write(vbsPath, vbsContent, 'utf8');

  const iconLocation = safeFallback ? `${safeFallback},0` : '';
  await runPs(buildShortcutInstallScript({ target, vbsPath, workDir: dir, iconLocation }));
  const status = await getShortcutStatus({ deps });
  const label = target === 'startmenu' ? '开始菜单' : target === 'desktop' ? '桌面' : '开始菜单与桌面';
  return {
    status,
    message: `已在${label}创建「${SHORTCUT_NAME.replace(/\.lnk$/i, '')}」快捷方式。`,
  };
}

export async function removeShortcut({ target = 'both', deps = {} } = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    throw new Error('增强启动快捷方式目前仅支持 Windows。');
  }
  const env = deps.env ?? process.env;
  const runPs = deps.runPowerShell ?? (script => defaultRunPs(script, env));
  await runPs(buildShortcutRemoveScript({ target }));
  const status = await getShortcutStatus({ deps });
  return {
    status,
    message: '已移除所选位置的增强启动快捷方式。',
  };
}
