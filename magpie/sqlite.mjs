// Dual-runtime SQLite helper: Magpie runs plugins under Bun while tests run under Node 24.
export async function openDatabase(filePath, { readOnly = false } = {}) {
  if (typeof globalThis.Bun !== 'undefined') {
    const { Database } = await import('bun:sqlite');
    return new Database(filePath, readOnly ? { readonly: true } : {});
  }
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(filePath, { readOnly });
}
