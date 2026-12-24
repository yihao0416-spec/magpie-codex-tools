import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function resolveCodexHome(override) {
  if (typeof override === 'string' && override.trim()) return path.resolve(override);
  const env = process.env.CODEX_HOME;
  if (typeof env === 'string' && env.trim()) return path.resolve(env);
  return path.join(os.homedir(), '.codex');
}

let cachedRunning = { at: 0, value: false };
export async function isCodexRunning() {
  if (process.platform !== 'win32') return false;
  const now = Date.now();
  if (now - cachedRunning.at < 3000) return cachedRunning.value;
  let running = false;
  try {
    const { stdout } = await exec('tasklist', ['/FI', 'IMAGENAME eq ChatGPT.exe', '/FO', 'CSV', '/NH'], {
      windowsHide: true, timeout: 2500,
    });
    running = /"ChatGPT\.exe"/i.test(stdout);
  } catch {}
  cachedRunning = { at: now, value: running };
  return running;
}

export function normalizeRolloutPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let clean = raw.trim();
  if (clean.startsWith('\\\\?\\')) clean = clean.slice(4);
  return clean;
}

export function isInsideDir(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  if (process.platform === 'win32') {
    return resolvedTarget.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return resolvedTarget.startsWith(prefix);
}
