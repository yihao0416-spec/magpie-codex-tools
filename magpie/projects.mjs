import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveCodexHome } from './codex-config.mjs';
import { openDatabase } from './sqlite.mjs';

const exec = promisify(execFile);
const VALID_STATUS = new Set(['todo', 'doing', 'done']);
const VALID_PRIORITY = new Set(['low', 'normal', 'high']);
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function normalizeCwdKey(cwd) {
  const cleaned = String(cwd ?? '').trim().replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function projectName(cwd) {
  const parts = String(cwd ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || String(cwd ?? '');
}

async function readStore(storePath) {
  try {
    const data = JSON.parse(await readFile(storePath, 'utf8'));
    if (data && typeof data === 'object' && data.projects && typeof data.projects === 'object') {
      return data;
    }
  } catch {}
  return { projects: {} };
}

async function writeStore(storePath, store) {
  await mkdir(path.dirname(storePath), { recursive: true });
  const tmpPath = storePath + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmpPath, JSON.stringify(store, null, 2) + '\n', 'utf8');
    await rename(tmpPath, storePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function listProjects({ codexHome = resolveCodexHome(), storePath } = {}) {
  const home = resolveCodexHome(codexHome);
  const store = storePath ? await readStore(storePath) : { projects: {} };
  const discovered = new Map();

  let db;
  try {
    db = await openDatabase(path.join(home, 'state_5.sqlite'), { readOnly: true });
    const rows = db.prepare(
      'SELECT id, title, name, cwd, model, updated_at, archived FROM threads WHERE cwd IS NOT NULL AND cwd != \'\' ORDER BY updated_at DESC LIMIT 600',
    ).all();
    for (const row of rows) {
      const key = normalizeCwdKey(row.cwd);
      if (!key) continue;
      let entry = discovered.get(key);
      if (!entry) {
        entry = { cwd: String(row.cwd), sessionCount: 0, lastActive: 0, recentSessions: [] };
        discovered.set(key, entry);
      }
      entry.sessionCount += 1;
      const rawUpdated = Number(row.updated_at) || 0;
      const updatedAt = rawUpdated > 1e12 ? rawUpdated : rawUpdated * 1000;
      if (updatedAt > entry.lastActive) entry.lastActive = updatedAt;
      if (entry.recentSessions.length < 5) {
        entry.recentSessions.push({
          id: String(row.id),
          title: String((row.name && String(row.name).trim()) || row.title || '未命名会话'),
          model: typeof row.model === 'string' ? row.model : '',
          updatedAt,
          archived: Boolean(row.archived),
        });
      }
    }
  } catch {}
  finally {
    db?.close();
  }

  const allKeys = new Set([...discovered.keys(), ...Object.keys(store.projects)]);
  const projects = [];
  for (const key of allKeys) {
    const disc = discovered.get(key);
    const saved = store.projects[key];
    const cwd = disc?.cwd || saved?.cwd || key;
    projects.push({
      key,
      cwd,
      name: (typeof saved?.name === 'string' && saved.name.trim()) ? saved.name.trim() : projectName(cwd),
      color: typeof saved?.color === 'string' && COLOR_RE.test(saved.color) ? saved.color : '',
      notes: typeof saved?.notes === 'string' ? saved.notes : '',
      tasks: Array.isArray(saved?.tasks) ? saved.tasks : [],
      sessionCount: disc?.sessionCount ?? 0,
      lastActive: disc?.lastActive ?? 0,
      recentSessions: disc?.recentSessions ?? [],
    });
  }

  projects.sort((a, b) => {
    if (b.tasks.length !== a.tasks.length && (a.lastActive === 0 || b.lastActive === 0)) {
      return b.tasks.length - a.tasks.length;
    }
    return b.lastActive - a.lastActive;
  });
  return { projects };
}

function ensureProjectEntry(store, cwd) {
  const cleanCwd = String(cwd ?? '').trim();
  if (!cleanCwd) throw new Error('无效的项目路径。');
  const key = normalizeCwdKey(cleanCwd);
  if (!store.projects[key]) {
    store.projects[key] = { cwd: cleanCwd, name: projectName(cleanCwd), color: '', notes: '', tasks: [] };
  }
  return { key, entry: store.projects[key] };
}

export async function upsertProject({ storePath, cwd, name, color, notes } = {}) {
  const store = await readStore(storePath);
  const { entry } = ensureProjectEntry(store, cwd);
  if (typeof name === 'string' && name.trim()) entry.name = name.trim().slice(0, 80);
  if (typeof color === 'string') entry.color = COLOR_RE.test(color) ? color : '';
  if (typeof notes === 'string') entry.notes = notes.slice(0, 4000);
  await writeStore(storePath, store);
  return entry;
}

export async function addTask({ storePath, cwd, title, detail = '', status = 'todo', priority = 'normal' } = {}) {
  const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 140) : '';
  if (!cleanTitle) throw new Error('请输入任务标题。');
  const safeStatus = VALID_STATUS.has(status) ? status : 'todo';
  const safePriority = VALID_PRIORITY.has(priority) ? priority : 'normal';
  const store = await readStore(storePath);
  const { entry } = ensureProjectEntry(store, cwd);
  const now = Date.now();
  const task = {
    id: randomUUID().slice(0, 12),
    title: cleanTitle,
    detail: typeof detail === 'string' ? detail.trim().slice(0, 1000) : '',
    status: safeStatus,
    priority: safePriority,
    createdAt: now,
    updatedAt: now,
  };
  entry.tasks.unshift(task);
  await writeStore(storePath, store);
  return task;
}

export async function updateTask({ storePath, cwd, taskId, title, detail, status, priority } = {}) {
  const store = await readStore(storePath);
  const key = normalizeCwdKey(cwd);
  const entry = store.projects[key];
  const task = entry?.tasks?.find(t => t.id === taskId);
  if (!task) throw new Error('未找到该任务。');
  if (typeof title === 'string' && title.trim()) task.title = title.trim().slice(0, 140);
  if (typeof detail === 'string') task.detail = detail.trim().slice(0, 1000);
  if (typeof status === 'string' && VALID_STATUS.has(status)) task.status = status;
  if (typeof priority === 'string' && VALID_PRIORITY.has(priority)) task.priority = priority;
  task.updatedAt = Date.now();
  await writeStore(storePath, store);
  return task;
}

export async function deleteTask({ storePath, cwd, taskId } = {}) {
  const store = await readStore(storePath);
  const key = normalizeCwdKey(cwd);
  const entry = store.projects[key];
  if (!entry?.tasks) return { deleted: false };
  const before = entry.tasks.length;
  entry.tasks = entry.tasks.filter(t => t.id !== taskId);
  if (entry.tasks.length !== before) await writeStore(storePath, store);
  return { deleted: entry.tasks.length !== before };
}

export async function openProjectFolder(cwd) {
  const clean = typeof cwd === 'string' ? cwd.trim() : '';
  if (!clean || !existsSync(clean)) throw new Error('项目目录不存在。');
  const info = await stat(clean);
  if (!info.isDirectory()) throw new Error('目标路径不是目录。');
  if (process.platform === 'win32') {
    await exec('explorer.exe', [clean], { windowsHide: false }).catch(() => {});
  }
  return { ok: true };
}
