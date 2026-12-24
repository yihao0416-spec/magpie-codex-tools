import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isCodexRunning, isInsideDir, normalizeRolloutPath, resolveCodexHome } from './codex-config.mjs';
import { openDatabase } from './sqlite.mjs';

const SAFE_TRASH_ID = /^[a-zA-Z0-9_-]+$/;
const SAFE_COLUMN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

async function fileSize(filePath) {
  if (!filePath) return 0;
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

function projectNameFromCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return '';
  const parts = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? '';
}

async function listTrash(trashDir) {
  const entries = [];
  let items;
  try { items = await readdir(trashDir, { withFileTypes: true }); }
  catch { return entries; }
  for (const item of items) {
    if (!item.isDirectory() || !SAFE_TRASH_ID.test(item.name)) continue;
    try {
      const meta = JSON.parse(await readFile(path.join(trashDir, item.name, 'meta.json'), 'utf8'));
      const row = meta?.row ?? {};
      entries.push({
        trashId: item.name,
        id: row.id ?? '',
        title: (row.name || row.title || '未命名会话').trim(),
        project: projectNameFromCwd(row.cwd),
        model: row.model ?? '',
        tokensUsed: Number(row.tokens_used) || 0,
        archived: Boolean(row.archived),
        bytes: Number(meta.bytes) || 0,
        deletedAt: Number(meta.deletedAt) || 0,
      });
    } catch {}
  }
  entries.sort((a, b) => b.deletedAt - a.deletedAt);
  return entries;
}

export async function listSessions({ codexHome = resolveCodexHome(), trashDir, checkRunning = true } = {}) {
  const home = resolveCodexHome(codexHome);
  const dbPath = path.join(home, 'state_5.sqlite');
  let sessions = [];
  let db;
  try {
    db = await openDatabase(dbPath, { readOnly: true });
    const rows = db.prepare(
      'SELECT id, title, name, cwd, model, tokens_used, created_at, updated_at, archived, rollout_path, is_pinned ' +
      'FROM threads ORDER BY updated_at DESC LIMIT 500',
    ).all();
    sessions = await Promise.all(rows.map(async row => {
      const rollout = normalizeRolloutPath(row.rollout_path);
      const validFile = rollout && isInsideDir(rollout, home) ? rollout : null;
      const bytes = await fileSize(validFile);
      const updated = Number(row.updated_at) || 0;
      const created = Number(row.created_at) || 0;
      return {
        id: String(row.id),
        title: String((row.name && String(row.name).trim()) || row.title || '未命名会话'),
        cwd: typeof row.cwd === 'string' ? row.cwd : '',
        project: projectNameFromCwd(row.cwd),
        model: typeof row.model === 'string' ? row.model : '',
        tokensUsed: Number(row.tokens_used) || 0,
        createdAt: created > 1e12 ? created : created * 1000,
        updatedAt: updated > 1e12 ? updated : updated * 1000,
        archived: Boolean(row.archived),
        isPinned: Boolean(row.is_pinned),
        bytes,
      };
    }));
  } finally {
    db?.close();
  }

  const trash = trashDir ? await listTrash(trashDir) : [];
  const codexRunning = checkRunning ? await isCodexRunning() : false;
  return { sessions, trash, codexRunning };
}

export async function deleteSessions({ codexHome = resolveCodexHome(), trashDir, ids, checkRunning = true } = {}) {
  if (!trashDir) throw new Error('未配置回收站目录。');
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error('请选择 1 到 100 个有效的会话。');
  }
  const home = resolveCodexHome(codexHome);
  const dbPath = path.join(home, 'state_5.sqlite');
  await mkdir(trashDir, { recursive: true });

  const deleted = [];
  let freedBytes = 0;
  let db;
  try {
    db = await openDatabase(dbPath, { readOnly: false });
    db.exec('PRAGMA busy_timeout = 3000;');
    const selectRow = db.prepare('SELECT * FROM threads WHERE id = ?');
    const deleteRow = db.prepare('DELETE FROM threads WHERE id = ?');

    for (const id of new Set(ids)) {
      const row = selectRow.get(id);
      if (!row) continue;

      const rollout = normalizeRolloutPath(row.rollout_path);
      const validFile = rollout && isInsideDir(rollout, home) ? rollout : null;
      const bytes = await fileSize(validFile);
      const trashId = Date.now() + '-' + randomUUID().slice(0, 8);
      const entryDir = path.join(trashDir, trashId);
      await mkdir(entryDir, { recursive: true });

      if (validFile && bytes >= 0) {
        try {
          await copyFile(validFile, path.join(entryDir, 'session.jsonl'));
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }
      await writeFile(
        path.join(entryDir, 'meta.json'),
        JSON.stringify({ trashId, deletedAt: Date.now(), row, rolloutPath: validFile, bytes }),
        'utf8',
      );

      deleteRow.run(id);
      if (validFile) {
        await rm(validFile, { force: true }).catch(() => {});
      }
      deleted.push(trashId);
      freedBytes += bytes;
    }
  } finally {
    db?.close();
  }

  return { deleted, freedBytes, ...(await listSessions({ codexHome: home, trashDir, checkRunning })) };
}

export async function restoreSessions({ codexHome = resolveCodexHome(), trashDir, trashIds, checkRunning = true } = {}) {
  if (!trashDir) throw new Error('未配置回收站目录。');
  if (!Array.isArray(trashIds) || !trashIds.length || trashIds.some(id => typeof id !== 'string' || !SAFE_TRASH_ID.test(id))) {
    throw new Error('无效的回收站项目。');
  }
  const home = resolveCodexHome(codexHome);
  const dbPath = path.join(home, 'state_5.sqlite');
  let restored = 0;
  let db;
  try {
    db = await openDatabase(dbPath, { readOnly: false });
    db.exec('PRAGMA busy_timeout = 3000;');

    for (const trashId of new Set(trashIds)) {
      const entryDir = path.join(trashDir, trashId);
      if (!isInsideDir(entryDir, trashDir)) continue;
      let meta;
      try { meta = JSON.parse(await readFile(path.join(entryDir, 'meta.json'), 'utf8')); }
      catch { continue; }
      const row = meta?.row;
      if (!row || typeof row !== 'object' || !row.id) continue;

      const rollout = normalizeRolloutPath(meta.rolloutPath);
      if (rollout && isInsideDir(rollout, home)) {
        const backupFile = path.join(entryDir, 'session.jsonl');
        try {
          await stat(backupFile);
          await mkdir(path.dirname(rollout), { recursive: true });
          await copyFile(backupFile, rollout);
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }

      const cols = Object.keys(row).filter(c => SAFE_COLUMN.test(c));
      if (!cols.length) continue;
      const colList = cols.map(c => `"${c}"`).join(', ');
      const placeholders = cols.map(() => '?').join(', ');
      const values = cols.map(c => row[c] === undefined ? null : row[c]);
      db.prepare(`INSERT OR REPLACE INTO threads (${colList}) VALUES (${placeholders})`).run(...values);

      await rm(entryDir, { recursive: true, force: true });
      restored += 1;
    }
  } finally {
    db?.close();
  }

  return { restored, ...(await listSessions({ codexHome: home, trashDir, checkRunning })) };
}

export async function purgeTrash({ trashDir, trashIds, all = false } = {}) {
  if (!trashDir) throw new Error('未配置回收站目录。');
  let targets = [];
  if (all) {
    try {
      targets = (await readdir(trashDir, { withFileTypes: true }))
        .filter(e => e.isDirectory() && SAFE_TRASH_ID.test(e.name))
        .map(e => e.name);
    } catch {}
  } else if (Array.isArray(trashIds)) {
    targets = trashIds.filter(id => typeof id === 'string' && SAFE_TRASH_ID.test(id));
  } else {
    throw new Error('无效的清空参数。');
  }

  let purged = 0;
  let freedBytes = 0;
  for (const trashId of new Set(targets)) {
    const entryDir = path.join(trashDir, trashId);
    if (!isInsideDir(entryDir, trashDir)) continue;
    try {
      const meta = JSON.parse(await readFile(path.join(entryDir, 'meta.json'), 'utf8'));
      freedBytes += Number(meta?.bytes) || 0;
    } catch {}
    try {
      await rm(entryDir, { recursive: true, force: true });
      purged += 1;
    } catch {}
  }
  return { purged, freedBytes };
}
