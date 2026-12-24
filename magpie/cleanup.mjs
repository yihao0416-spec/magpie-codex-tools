import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { isCodexRunning, isInsideDir, normalizeRolloutPath, resolveCodexHome } from './codex-config.mjs';
import { openDatabase } from './sqlite.mjs';

const BACKUP_FILE_RE = /^(config\.toml\.bak(\..+)?|hooks\.json\.bak)$/;
const LOG_FILE_RE = /^logs_2\.sqlite(-shm|-wal)?$/;

const CATEGORY_DEFS = [
  { id: 'tmp', label: '临时文件', description: '.tmp 与 tmp 目录中的缓存与解压残留', risk: 'safe', defaultSelected: true },
  { id: 'cache', label: '运行缓存', description: 'cache 目录中的临时缓存文件', risk: 'safe', defaultSelected: true },
  { id: 'config_backups', label: '历史配置备份', description: 'config.toml.bak* 与 hooks.json.bak', risk: 'safe', defaultSelected: true },
  { id: 'orphan_sessions', label: '孤立会话日志', description: '未在 state_5.sqlite 中引用的残留 .jsonl 文件', risk: 'safe', defaultSelected: true },
  { id: 'archived_sessions', label: '已归档日志目录', description: 'archived_sessions 目录中的历史归档文件', risk: 'normal', defaultSelected: false },
  { id: 'visualizations', label: '可视化缓存', description: 'visualizations 目录中的生成资源', risk: 'normal', defaultSelected: false },
  { id: 'logs', label: '运行时日志库', description: 'logs_2.sqlite*（建议先关闭 Codex 后再清理）', risk: 'caution', defaultSelected: false },
];

async function collectFiles(dirPath, rootHome, filter) {
  const found = [];
  if (!isInsideDir(dirPath, rootHome)) return found;
  let entries;
  try { entries = await readdir(dirPath, { withFileTypes: true }); }
  catch { return found; }

  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (!isInsideDir(full, rootHome)) continue;
    if (entry.isDirectory()) {
      found.push(...await collectFiles(full, rootHome, filter));
    } else if (entry.isFile()) {
      if (filter && !filter(full, entry.name)) continue;
      try {
        const info = await stat(full);
        found.push({ path: full, bytes: info.size });
      } catch {}
    }
  }
  return found;
}

async function readReferencedRollouts(home) {
  const refs = new Set();
  let db;
  try {
    db = await openDatabase(path.join(home, 'state_5.sqlite'), { readOnly: true });
    const rows = db.prepare('SELECT rollout_path FROM threads').all();
    for (const row of rows) {
      const clean = normalizeRolloutPath(row?.rollout_path);
      if (clean) {
        const resolved = path.resolve(clean);
        refs.add(process.platform === 'win32' ? resolved.toLowerCase() : resolved);
      }
    }
  } catch {
    return null;
  } finally {
    db?.close();
  }
  return refs;
}

async function gatherCategoryFiles(home, categoryId, referenced) {
  switch (categoryId) {
    case 'tmp': {
      const a = await collectFiles(path.join(home, '.tmp'), home);
      const b = await collectFiles(path.join(home, 'tmp'), home);
      return [...a, ...b];
    }
    case 'cache':
      return collectFiles(path.join(home, 'cache'), home);
    case 'config_backups': {
      const found = [];
      let entries;
      try { entries = await readdir(home, { withFileTypes: true }); }
      catch { return found; }
      for (const entry of entries) {
        if (!entry.isFile() || !BACKUP_FILE_RE.test(entry.name)) continue;
        const full = path.join(home, entry.name);
        if (!isInsideDir(full, home)) continue;
        try {
          const info = await stat(full);
          found.push({ path: full, bytes: info.size });
        } catch {}
      }
      return found;
    }
    case 'orphan_sessions': {
      if (!referenced) return [];
      const isOrphan = (full, name) => {
        if (!name.toLowerCase().endsWith('.jsonl')) return false;
        const resolved = path.resolve(full);
        const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        return !referenced.has(key);
      };
      const a = await collectFiles(path.join(home, 'sessions'), home, isOrphan);
      const b = await collectFiles(path.join(home, 'archived_sessions'), home, isOrphan);
      return [...a, ...b];
    }
    case 'archived_sessions':
      return collectFiles(path.join(home, 'archived_sessions'), home);
    case 'visualizations':
      return collectFiles(path.join(home, 'visualizations'), home);
    case 'logs': {
      const found = [];
      let entries;
      try { entries = await readdir(home, { withFileTypes: true }); }
      catch { return found; }
      for (const entry of entries) {
        if (!entry.isFile() || !LOG_FILE_RE.test(entry.name)) continue;
        const full = path.join(home, entry.name);
        if (!isInsideDir(full, home)) continue;
        try {
          const info = await stat(full);
          found.push({ path: full, bytes: info.size });
        } catch {}
      }
      return found;
    }
    default:
      return [];
  }
}

export async function scanCleanup({ codexHome = resolveCodexHome(), checkRunning = true } = {}) {
  const home = resolveCodexHome(codexHome);
  const referenced = await readReferencedRollouts(home);
  const categories = [];
  let totalBytes = 0;

  for (const def of CATEGORY_DEFS) {
    const files = await gatherCategoryFiles(home, def.id, referenced);
    const bytes = files.reduce((sum, f) => sum + f.bytes, 0);
    totalBytes += bytes;
    categories.push({ ...def, files: files.length, bytes });
  }

  const codexRunning = checkRunning ? await isCodexRunning() : false;
  return { totalBytes, codexRunning, categories };
}

export async function runCleanup({ codexHome = resolveCodexHome(), categories = [], checkRunning = true } = {}) {
  const home = resolveCodexHome(codexHome);
  const allowed = new Set(CATEGORY_DEFS.map(d => d.id));
  const selected = [...new Set(Array.isArray(categories) ? categories.filter(id => allowed.has(id)) : [])];
  if (!selected.length) throw new Error('请至少选择一个清理项。');

  const referenced = selected.includes('orphan_sessions') ? await readReferencedRollouts(home) : null;
  const seen = new Set();
  let freedBytes = 0;
  let removedFiles = 0;
  let skippedFiles = 0;

  for (const categoryId of selected) {
    const files = await gatherCategoryFiles(home, categoryId, referenced);
    for (const file of files) {
      if (!isInsideDir(file.path, home)) continue;
      const key = process.platform === 'win32' ? file.path.toLowerCase() : file.path;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        await rm(file.path, { force: true });
        freedBytes += file.bytes;
        removedFiles += 1;
      } catch {
        skippedFiles += 1;
      }
    }
  }

  const scan = await scanCleanup({ codexHome: home, checkRunning });
  return { freedBytes, removedFiles, skippedFiles, scan };
}
