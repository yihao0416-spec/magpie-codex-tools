import { readSettings, writeSettings, VALID_PROVIDER_ID } from './config.mjs';
import { relayController } from './relay.mjs';
import { validateUserCustomCss } from './safe-css.mjs';

export const switches = ['compression', 'usage', 'cache', 'context', 'metrics', 'hotkey'];

export function createControls(directory, path, relay = relayController(directory), widget = null, { onEnhanceChange, onConfigChange, getWidgetStatus } = {}) {
  const warnings = {};

  async function restore() {
    const settings = await readSettings(path);
    try {
      if (settings.compressionProviders === null && settings.compression) {
        const applied = await relay.apply(null, { tolerateUnsupported: true });
        if (Array.isArray(applied)) {
          await writeSettings(path, {
            ...settings,
            compressionProviders: applied,
            compression: applied.length > 0,
          }).catch(() => {});
        }
      } else {
        await relay.apply(settings.compressionProviders, { tolerateUnsupported: true });
      }
    } catch (error) { warnings.compression = error.message; }
    if (widget && typeof widget.apply === 'function') {
      try { await widget.apply(settings); }
      catch (error) { warnings.usage = error.message; }
    }
  }

  async function state() {
    const settings = await readSettings(path);
    const transport = await relay.status().catch(() => ({
      routes: [],
      last: null,
      summary: { enabledCount: 0, requests: 0, compressed: 0, originalBytes: 0, sentBytes: 0, savedBytes: 0 },
      running: false,
    }));
    const compressionProviders = settings.compressionProviders ??
      transport.routes.filter(r => r.enabled || r.attached).map(r => r.id);
    const widgetStatus = typeof getWidgetStatus === 'function'
      ? getWidgetStatus(settings.usage)
      : (widget?.status ?? (settings.usage ? 'waiting' : 'off'));
    return {
      usage: settings.usage,
      cache: settings.cache,
      context: settings.context,
      metrics: settings.metrics,
      hotkey: settings.hotkey,
      enhance: settings.enhance,
      compression: settings.compressionProviders === null ? settings.compression : compressionProviders.length > 0,
      compressionProviders,
      ...transport,
      widget: widgetStatus,
      warnings,
    };
  }

  async function change(key, value, id) {
    if (key === 'provider') {
      if (typeof id !== 'string' || !VALID_PROVIDER_ID.test(id) || typeof value !== 'boolean') {
        throw new Error('无效的供应商开关设置。');
      }
      const previous = await readSettings(path);
      let currentIds = previous.compressionProviders;
      if (currentIds === null) {
        if (previous.compression) {
          const transport = await relay.status().catch(() => ({ routes: [] }));
          currentIds = transport.routes.filter(r => r.attached || r.enabled).map(r => r.id);
        } else {
          currentIds = [];
        }
      }
      const nextSet = new Set(currentIds);
      if (value) nextSet.add(id);
      else nextSet.delete(id);
      const nextIds = Array.from(nextSet);
      const next = { ...previous, compressionProviders: nextIds, compression: nextIds.length > 0 };
      const rollbackIds = previous.compressionProviders === null
        ? (previous.compression ? currentIds : [])
        : previous.compressionProviders;
      try {
        const applied = await relay.apply(nextIds);
        const savedIds = Array.isArray(applied) ? applied : nextIds;
        const saved = { ...next, compressionProviders: savedIds, compression: savedIds.length > 0 };
        try { await writeSettings(path, saved); }
        catch { throw new Error('设置保存失败，请检查插件数据目录。'); }
        delete warnings.compression;
      } catch (error) {
        try { await relay.apply(rollbackIds); }
        catch (rollbackError) { warnings.compression = rollbackError.message; }
        throw error;
      }
      return state();
    }

    if (!switches.includes(key) || typeof value !== 'boolean') throw new Error('无效的开关设置。');
    const previous = await readSettings(path);

    if (key === 'compression') {
      const target = value ? true : [];
      const rollback = previous.compressionProviders === null
        ? (previous.compression ? null : [])
        : previous.compressionProviders;
      try {
        const applied = await relay.apply(target);
        const savedIds = Array.isArray(applied) ? applied : (value ? [] : []);
        const next = { ...previous, compressionProviders: savedIds, compression: value ? savedIds.length > 0 || !Array.isArray(applied) : false };
        try { await writeSettings(path, next); }
        catch { throw new Error('设置保存失败，请检查插件数据目录。'); }
        delete warnings.compression;
      } catch (error) {
        try { await relay.apply(rollback); }
        catch (rollbackError) { warnings.compression = rollbackError.message; }
        throw error;
      }
      return state();
    }

    const next = { ...previous, [key]: value };
    try {
      if (widget && typeof widget.apply === 'function') await widget.apply(next);
      try { await writeSettings(path, next); }
      catch { throw new Error('设置保存失败，请检查插件数据目录。'); }
      delete warnings.usage;
      await onConfigChange?.(next);
    } catch (error) {
      if (widget && typeof widget.apply === 'function') {
        try { await widget.apply(previous); }
        catch (rollbackError) { warnings.usage = rollbackError.message; }
      }
      throw error;
    }
    return state();
  }

  async function updateEnhance(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('无效的增强配置。');
    }
    if (patch.customCss !== undefined) {
      const check = validateUserCustomCss(patch.customCss);
      if (!check.ok) throw new Error(check.error);
    }
    const previous = await readSettings(path);
    const mergedAppearance = patch.appearance && typeof patch.appearance === 'object' && !Array.isArray(patch.appearance)
      ? {
          ...previous.enhance.appearance,
          ...patch.appearance,
          surfaceTransparency: {
            ...previous.enhance.appearance.surfaceTransparency,
            ...(patch.appearance.surfaceTransparency && typeof patch.appearance.surfaceTransparency === 'object' && !Array.isArray(patch.appearance.surfaceTransparency)
              ? patch.appearance.surfaceTransparency
              : {}),
          },
        }
      : previous.enhance.appearance;
    const next = {
      ...previous,
      enhance: {
        ...previous.enhance,
        ...patch,
        appearance: mergedAppearance,
      },
    };
    try { await writeSettings(path, next); }
    catch { throw new Error('设置保存失败，请检查插件数据目录。'); }
    const saved = await readSettings(path);
    await onEnhanceChange?.(saved.enhance);
    return state();
  }

  async function rebindCompression() {
    const settings = await readSettings(path);
    let target;
    if (Array.isArray(settings.compressionProviders) && settings.compressionProviders.length > 0) {
      target = settings.compressionProviders;
    } else if (settings.compressionProviders === null && settings.compression) {
      target = null;
    } else {
      const transport = await relay.status().catch(() => ({ routes: [] }));
      target = transport.routes.filter(r => r.attached && r.supported).map(r => r.id);
    }
    await relay.apply(target, { rebind: true, tolerateUnsupported: true });
    delete warnings.compression;
    return state();
  }

  async function resetCompressionStats() {
    await relay.resetStats?.();
    return state();
  }

  return { restore, state, change, updateEnhance, rebindCompression, resetCompressionStats };
}
