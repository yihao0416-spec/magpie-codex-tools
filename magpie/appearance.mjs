const HEX6_RE = /^#[0-9a-fA-F]{6}$/;

export const APPEARANCE_PRESETS = Object.freeze([
  {
    id: 'author',
    label: '作者默认',
    description: '均衡通透暗色遮罩与青蓝强调',
    shell: 'dark',
    overlayColor: '#000000',
    overlayOpacity: 50,
    textColor: '#ffffff',
    mutedColor: '#c5cbd7',
    accentColor: '#67DCE7',
    caretColor: '',
    borderOpacity: 35,
    composerColor: '#0d1524',
    menuColor: '#0d1524',
    composerBlur: 9,
    menuBlur: 9,
    menuTransparency: 40,
    surfaceTransparency: { sidebar: 90, message: 100, messageFocused: 100, composer: 40, composerFocused: 40 },
  },
  {
    id: 'hacker-green',
    label: '黑客绿',
    description: '高对比绿框与荧光绿光标',
    shell: 'dark',
    overlayColor: '#000000',
    overlayOpacity: 60,
    textColor: '#ffffff',
    mutedColor: '#c5cbd7',
    accentColor: '#00c800',
    caretColor: '#96ff00',
    borderOpacity: 90,
    composerColor: '#266d3c',
    menuColor: '#266d3c',
    composerBlur: 9,
    menuBlur: 9,
    menuTransparency: 80,
    surfaceTransparency: { sidebar: 90, message: 100, messageFocused: 100, composer: 80, composerFocused: 80 },
  },
  {
    id: 'heavy-frost',
    label: '重磨砂',
    description: '强模糊毛玻璃输入区与菜单',
    shell: 'dark',
    overlayColor: '#000000',
    overlayOpacity: 25,
    textColor: '#ffffff',
    mutedColor: '#c5cbd7',
    accentColor: '#4f8cff',
    caretColor: '',
    borderOpacity: 35,
    composerColor: '#0d1524',
    menuColor: '#0d1524',
    composerBlur: 36,
    menuBlur: 36,
    menuTransparency: 45,
    surfaceTransparency: { sidebar: 100, message: 100, messageFocused: 100, composer: 45, composerFocused: 45 },
  },
  {
    id: 'night-glaze',
    label: '夜釉',
    description: '轻透深蓝釉面，适合夜景壁纸',
    shell: 'dark',
    overlayColor: '#000000',
    overlayOpacity: 25,
    textColor: '#ffffff',
    mutedColor: '#c5cbd7',
    accentColor: '#4f8cff',
    caretColor: '',
    borderOpacity: 35,
    composerColor: '#0d1524',
    menuColor: '#0d1524',
    composerBlur: 22,
    menuBlur: 22,
    menuTransparency: 60,
    surfaceTransparency: { sidebar: 100, message: 100, messageFocused: 100, composer: 60, composerFocused: 60 },
  },
  {
    id: 'readability-first',
    label: '高可读',
    description: '更稳重的模糊与输入区不透明度',
    shell: 'dark',
    overlayColor: '#000000',
    overlayOpacity: 25,
    textColor: '#ffffff',
    mutedColor: '#c5cbd7',
    accentColor: '#4f8cff',
    caretColor: '',
    borderOpacity: 35,
    composerColor: '#0d1524',
    menuColor: '#0d1524',
    composerBlur: 24,
    menuBlur: 24,
    menuTransparency: 40,
    surfaceTransparency: { sidebar: 100, message: 100, messageFocused: 100, composer: 40, composerFocused: 40 },
  },
  {
    id: 'true-color',
    label: '真彩',
    description: '清透冰蓝玻璃与原图色彩呈现',
    shell: 'dark',
    overlayColor: '#000000',
    overlayOpacity: 25,
    textColor: '#ffffff',
    mutedColor: '#c5cbd7',
    accentColor: '#4f8cff',
    caretColor: '',
    borderOpacity: 35,
    composerColor: '#67DCE7',
    menuColor: '#67DCE7',
    composerBlur: 18,
    menuBlur: 18,
    menuTransparency: 50,
    surfaceTransparency: { sidebar: 100, message: 100, messageFocused: 100, composer: 50, composerFocused: 50 },
  },
  {
    id: 'purple-mood',
    label: '紫韵',
    description: '薰衣草紫玻璃与柔和光标',
    shell: 'dark',
    overlayColor: '#000000',
    overlayOpacity: 50,
    textColor: '#ffffff',
    mutedColor: '#c5cbd7',
    accentColor: '#b388ff',
    caretColor: '#b388ff',
    borderOpacity: 90,
    composerColor: '#533b78',
    menuColor: '#533b78',
    composerBlur: 9,
    menuBlur: 9,
    menuTransparency: 80,
    surfaceTransparency: { sidebar: 90, message: 100, messageFocused: 100, composer: 80, composerFocused: 80 },
  },
]);

const PRESET_MAP = new Map(APPEARANCE_PRESETS.map(p => [p.id, p]));

export const DEFAULT_APPEARANCE = Object.freeze({
  shell: 'auto',
  overlayColor: '#000000',
  overlayOpacity: 45,
  textColor: '',
  mutedColor: '',
  composerColor: '#0d1524',
  menuColor: '#0d1524',
  accentColor: '',
  caretColor: '',
  composerBlur: 14,
  menuBlur: 14,
  menuTransparency: 45,
  borderOpacity: 35,
  imageFocusX: 50,
  imageFocusY: 50,
  imageZoom: 100,
  safeArea: 'none',
  surfaceTransparency: Object.freeze({
    sidebar: 75,
    message: 100,
    messageFocused: 92,
    composer: 45,
    composerFocused: 35,
  }),
});

export function isPresetId(id) {
  return typeof id === 'string' && PRESET_MAP.has(id);
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(Math.min(max, Math.max(min, num)));
}

function normalizeHex(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (HEX6_RE.test(trimmed)) return trimmed.toLowerCase();
  const hex3 = /^#([0-9a-fA-F]{3})$/.exec(trimmed);
  if (hex3) {
    const [r, g, b] = hex3[1];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  const hex8 = /^#([0-9a-fA-F]{6})[0-9a-fA-F]{2}$/.exec(trimmed);
  if (hex8) return `#${hex8[1]}`.toLowerCase();
  return fallback;
}

export function normalizeAppearance(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const st = src.surfaceTransparency && typeof src.surfaceTransparency === 'object' && !Array.isArray(src.surfaceTransparency)
    ? src.surfaceTransparency
    : {};
  const shell = ['auto', 'light', 'dark'].includes(src.shell) ? src.shell : DEFAULT_APPEARANCE.shell;
  const safeArea = ['none', 'left', 'right'].includes(src.safeArea) ? src.safeArea : DEFAULT_APPEARANCE.safeArea;
  return {
    shell,
    overlayColor: normalizeHex(src.overlayColor, DEFAULT_APPEARANCE.overlayColor) || DEFAULT_APPEARANCE.overlayColor,
    overlayOpacity: clampInt(src.overlayOpacity, 0, 100, DEFAULT_APPEARANCE.overlayOpacity),
    textColor: normalizeHex(src.textColor, ''),
    mutedColor: normalizeHex(src.mutedColor, ''),
    composerColor: normalizeHex(src.composerColor, DEFAULT_APPEARANCE.composerColor) || DEFAULT_APPEARANCE.composerColor,
    menuColor: normalizeHex(src.menuColor, DEFAULT_APPEARANCE.menuColor) || DEFAULT_APPEARANCE.menuColor,
    accentColor: normalizeHex(src.accentColor, ''),
    caretColor: normalizeHex(src.caretColor, ''),
    composerBlur: clampInt(src.composerBlur, 0, 60, DEFAULT_APPEARANCE.composerBlur),
    menuBlur: clampInt(src.menuBlur, 0, 60, DEFAULT_APPEARANCE.menuBlur),
    menuTransparency: clampInt(src.menuTransparency, 0, 100, DEFAULT_APPEARANCE.menuTransparency),
    borderOpacity: clampInt(src.borderOpacity, 0, 100, DEFAULT_APPEARANCE.borderOpacity),
    imageFocusX: clampInt(src.imageFocusX, 0, 100, DEFAULT_APPEARANCE.imageFocusX),
    imageFocusY: clampInt(src.imageFocusY, 0, 100, DEFAULT_APPEARANCE.imageFocusY),
    imageZoom: clampInt(src.imageZoom, 100, 200, DEFAULT_APPEARANCE.imageZoom),
    safeArea,
    surfaceTransparency: {
      sidebar: clampInt(st.sidebar, 0, 100, DEFAULT_APPEARANCE.surfaceTransparency.sidebar),
      message: clampInt(st.message, 0, 100, DEFAULT_APPEARANCE.surfaceTransparency.message),
      messageFocused: clampInt(st.messageFocused, 0, 100, DEFAULT_APPEARANCE.surfaceTransparency.messageFocused),
      composer: clampInt(st.composer, 0, 100, DEFAULT_APPEARANCE.surfaceTransparency.composer),
      composerFocused: clampInt(st.composerFocused, 0, 100, DEFAULT_APPEARANCE.surfaceTransparency.composerFocused),
    },
  };
}

export function applyPresetToAppearance(current, presetId) {
  const base = normalizeAppearance(current);
  const preset = PRESET_MAP.get(presetId);
  if (!preset) return base;
  return normalizeAppearance({
    ...base,
    shell: preset.shell,
    overlayColor: preset.overlayColor,
    overlayOpacity: preset.overlayOpacity,
    textColor: preset.textColor,
    mutedColor: preset.mutedColor,
    accentColor: preset.accentColor,
    caretColor: preset.caretColor,
    borderOpacity: preset.borderOpacity,
    composerColor: preset.composerColor,
    menuColor: preset.menuColor,
    composerBlur: preset.composerBlur,
    menuBlur: preset.menuBlur,
    menuTransparency: preset.menuTransparency,
    surfaceTransparency: { ...preset.surfaceTransparency },
    // Keep image composition untouched
    imageFocusX: base.imageFocusX,
    imageFocusY: base.imageFocusY,
    imageZoom: base.imageZoom,
    safeArea: base.safeArea,
  });
}

export function appearanceFromThemeJson(themeJson, current = DEFAULT_APPEARANCE) {
  const base = normalizeAppearance(current);
  const theme = themeJson && typeof themeJson === 'object' ? themeJson : {};
  const art = theme.art && typeof theme.art === 'object' ? theme.art : {};
  const colors = theme.colors && typeof theme.colors === 'object' ? theme.colors : {};
  const patch = {
    ...base,
    surfaceTransparency: { ...base.surfaceTransparency },
  };
  if (['auto', 'light', 'dark'].includes(theme.appearance)) patch.shell = theme.appearance;
  if (typeof art.focusX === 'number' && Number.isFinite(art.focusX)) {
    patch.imageFocusX = Math.round(Math.min(1, Math.max(0, art.focusX)) * 100);
  }
  if (typeof art.focusY === 'number' && Number.isFinite(art.focusY)) {
    patch.imageFocusY = Math.round(Math.min(1, Math.max(0, art.focusY)) * 100);
  }
  if (typeof art.zoom === 'number' && Number.isFinite(art.zoom)) {
    patch.imageZoom = Math.round(Math.min(2, Math.max(1, art.zoom)) * 100);
  }
  if (['none', 'left', 'right'].includes(art.safeArea)) patch.safeArea = art.safeArea;

  const bgHex = normalizeHex(colors.background, '');
  const panelHex = normalizeHex(colors.panel, '');
  const textHex = normalizeHex(colors.text, '');
  const mutedHex = normalizeHex(colors.muted, '');
  const accentHex = normalizeHex(colors.accent, '');
  if (bgHex) patch.overlayColor = bgHex;
  if (panelHex) {
    patch.composerColor = panelHex;
    patch.menuColor = panelHex;
  }
  if (textHex) patch.textColor = textHex;
  if (mutedHex) patch.mutedColor = mutedHex;
  if (accentHex) patch.accentColor = accentHex;
  return normalizeAppearance(patch);
}
