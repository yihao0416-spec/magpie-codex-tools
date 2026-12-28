import { createHash } from 'node:crypto';

const MAX_SAFE_CSS_BYTES = 262_144;
const MAX_RULES = 128;
const MAX_DECLARATIONS = 512;
const MAX_VALUE_CHARACTERS = 512;
const RUNTIME_CASCADE_LAYER = 'dreamskin-community';

export const SAFE_CSS_PARTS = Object.freeze([
  'root',
  'nav-rail',
  'sidebar',
  'sidebar-item',
  'main',
  'header',
  'home',
  'home-hero',
  'project-list',
  'thread',
  'message',
  'code-block',
  'tool-card',
  'composer',
  'composer-context',
  'composer-toolbar',
  'button',
  'popover',
  'dialog',
]);

export const SAFE_CSS_STATES = Object.freeze(['hover', 'focus-visible']);

export const SAFE_CSS_VARIABLES = Object.freeze([
  '--ds-theme-color-background',
  '--ds-theme-color-panel',
  '--ds-theme-color-panel-alt',
  '--ds-theme-color-accent',
  '--ds-theme-color-accent-alt',
  '--ds-theme-color-secondary',
  '--ds-theme-color-highlight',
  '--ds-theme-color-text',
  '--ds-theme-color-muted',
  '--ds-theme-color-line',
  '--ds-theme-font-family',
  '--ds-theme-font-scale',
  '--ds-theme-surface-opacity',
  '--ds-theme-surface-blur',
  '--ds-theme-surface-radius',
  '--ds-theme-surface-border-alpha',
  '--ds-theme-surface-shadow',
  '--ds-theme-image-focus-x',
  '--ds-theme-image-focus-y',
  '--ds-theme-image-zoom',
  '--ds-theme-image-dim',
  '--ds-theme-image-task-intensity',
  '--ds-theme-density-scale',
  '--ds-theme-motion-level',
]);

const PARTS = new Set(SAFE_CSS_PARTS);
const STATES = new Set(SAFE_CSS_STATES);
const VARIABLES = new Set(SAFE_CSS_VARIABLES);
const COLOR_VARIABLES = new Set(SAFE_CSS_VARIABLES.filter(v => v.includes('-color-')));
const CORE_BACKGROUND_PARTS = new Set(['sidebar', 'main', 'home']);

const COLOR_PROPERTIES = new Set([
  'color',
  'background-color',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
]);
const WIDTH_PROPERTIES = new Set([
  'border-width',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
]);
const STYLE_PROPERTIES = new Set([
  'border-style',
  'border-top-style',
  'border-right-style',
  'border-bottom-style',
  'border-left-style',
]);
const RADIUS_PROPERTIES = new Set([
  'border-radius',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-right-radius',
  'border-bottom-left-radius',
]);
const SPACING_PROPERTIES = new Set(['gap', 'row-gap', 'column-gap']);
const TRANSITION_TARGETS = new Set([
  ...COLOR_PROPERTIES,
  ...WIDTH_PROPERTIES,
  ...RADIUS_PROPERTIES,
  ...SPACING_PROPERTIES,
  'box-shadow',
  'opacity',
  'backdrop-filter',
  'font-size',
  'font-weight',
  'line-height',
  'letter-spacing',
]);
const SAFE_PROPERTIES = new Set([
  ...TRANSITION_TARGETS,
  ...STYLE_PROPERTIES,
  'font-family',
  'transition-duration',
  'transition-property',
]);

const ALLOWED_FONT_FAMILIES = new Set([
  'system-ui',
  '-apple-system',
  'blinkmacsystemfont',
  'ui-sans-serif',
  'ui-rounded',
  'ui-serif',
  'ui-monospace',
  'sans-serif',
  'serif',
  'monospace',
]);

const FORBIDDEN_CONTROL = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/u;
const PROVENANCE_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const NUMBER_RE = '(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?|0?\\.[0-9]+';
const SIGNED_NUMBER_RE = `-?(?:${NUMBER_RE})`;
const HEX_COLOR_RE = /^#[0-9a-f]{3}(?:[0-9a-f]|[0-9a-f]{3}(?:[0-9a-f]{2})?)?$/i;
const SIMPLE_SELECTOR_RE = /^\[data-ds-part="([a-z]+(?:-[a-z]+)*)"\](?::([a-z-]+))?$/;
const PROPERTY_NAME_RE = /^[a-z][a-z-]*$/;
const VAR_FN_RE = /^var\(\s*(--[a-z0-9-]+)\s*\)$/;
const FILTER_FN_RE = /^(blur|saturate|brightness|contrast)\(\s*(.+?)\s*\)$/i;
const SAFE_WS = new Set(['\t', '\n', '\r', '\f', ' ']);

export class SafeCssValidationError extends Error {
  constructor(code, message, line = 1, column = 1) {
    super(`${message} (${line}:${column})`);
    this.name = 'SafeCssValidationError';
    this.code = code;
    this.line = line;
    this.column = column;
  }
}

function splitTopLevel(value, separator) {
  const out = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === separator && depth === 0) {
      out.push(value.slice(start, i).trim());
      start = i + 1;
    }
    if (depth < 0) return null;
  }
  if (depth !== 0) return null;
  out.push(value.slice(start).trim());
  return out;
}

function splitWhitespace(value) {
  const out = [];
  let start = -1;
  let depth = 0;
  for (let i = 0; i <= value.length; i += 1) {
    const ch = value[i] ?? ' ';
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    const isWs = SAFE_WS.has(ch);
    if (start === -1 && !isWs) start = i;
    if (start !== -1 && isWs && depth === 0) {
      out.push(value.slice(start, i));
      start = -1;
    }
    if (depth < 0) return null;
  }
  return depth === 0 ? out : null;
}

function numeric(value, min, max, unit = '') {
  const escaped = unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^(?:${SIGNED_NUMBER_RE})${escaped}$`, 'i');
  if (!re.test(value)) return false;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) && n >= min && n <= max;
}

function zeroOrPx(value, min, max) {
  return value === '0' || numeric(value, min, max, 'px');
}

function isRegisteredVar(value, allowed = VARIABLES) {
  const match = value.match(VAR_FN_RE);
  return Boolean(match && allowed.has(match[1]));
}

function isColorChannel(value) {
  if (value.endsWith('%')) return numeric(value.slice(0, -1), 0, 100);
  return /^(?:0|[1-9][0-9]{0,2})$/.test(value) && Number(value) <= 255;
}

function isAlphaChannel(value) {
  if (value.endsWith('%')) return numeric(value.slice(0, -1), 0, 100);
  return numeric(value, 0, 1);
}

function isColorValue(value, property) {
  if (isRegisteredVar(value, COLOR_VARIABLES)) return true;
  if (HEX_COLOR_RE.test(value)) return true;
  const kw = value.toLowerCase();
  if (kw === 'currentcolor') return true;
  if (kw === 'transparent') return property !== 'color';
  const match = value.match(/^(rgb|rgba)\((.*)\)$/i);
  if (!match) return false;
  const parts = splitTopLevel(match[2], ',');
  const expected = match[1].toLowerCase() === 'rgb' ? 3 : 4;
  if (!parts || parts.length !== expected) return false;
  return parts.slice(0, 3).every(isColorChannel) && (expected === 3 || isAlphaChannel(parts[3]));
}

function isRepeated(value, min, max, check) {
  const items = splitWhitespace(value);
  return Boolean(items && items.length >= min && items.length <= max && items.every(check));
}

function isShadowValue(value) {
  if (value.toLowerCase() === 'none') return true;
  const shadows = splitTopLevel(value, ',');
  if (!shadows || shadows.length < 1 || shadows.length > 2) return false;
  return shadows.every(shadow => {
    const tokens = splitWhitespace(shadow);
    if (!tokens) return false;
    if (tokens[0]?.toLowerCase() === 'inset') tokens.shift();
    if (tokens.length < 3 || tokens.length > 5) return false;
    const color = tokens.pop();
    if (!isColorValue(color, 'box-shadow')) return false;
    if (!zeroOrPx(tokens[0], -32, 32) || !zeroOrPx(tokens[1], -32, 32)) return false;
    if (tokens[2] !== undefined && !zeroOrPx(tokens[2], 0, 48)) return false;
    return tokens[3] === undefined || zeroOrPx(tokens[3], -8, 16);
  });
}

function isBackdropFilterValue(value) {
  if (value.toLowerCase() === 'none') return true;
  const filters = splitWhitespace(value);
  if (!filters || filters.length < 1 || filters.length > 4) return false;
  const seen = new Set();
  for (let i = 0; i < filters.length; i += 1) {
    const m = filters[i].match(FILTER_FN_RE);
    if (!m) return false;
    const name = m[1].toLowerCase();
    const arg = m[2].trim();
    if (seen.has(name)) return false;
    seen.add(name);
    if (name === 'blur') {
      if (i !== 0 || !(isRegisteredVar(arg, new Set(['--ds-theme-surface-blur'])) || zeroOrPx(arg, 0, 30))) {
        return false;
      }
    } else if (name === 'saturate') {
      if (!numeric(arg, 0.5, 2)) return false;
    } else if (name === 'brightness' || name === 'contrast') {
      if (!numeric(arg, 0.8, 1.5)) return false;
    } else {
      return false;
    }
  }
  return seen.has('blur');
}

function isValidValue(property, value) {
  if (COLOR_PROPERTIES.has(property)) return isColorValue(value, property);
  if (WIDTH_PROPERTIES.has(property)) return isRepeated(value, 1, 4, v => zeroOrPx(v, 0, 4));
  if (STYLE_PROPERTIES.has(property)) {
    return isRepeated(value, 1, 4, v => ['none', 'solid', 'dashed', 'dotted'].includes(v.toLowerCase()));
  }
  if (RADIUS_PROPERTIES.has(property)) {
    if (isRegisteredVar(value, new Set(['--ds-theme-surface-radius']))) return true;
    return isRepeated(value, 1, 4, v => zeroOrPx(v, 0, 28));
  }
  if (SPACING_PROPERTIES.has(property)) return zeroOrPx(value, 0, 24);
  if (property === 'box-shadow') return isShadowValue(value);
  if (property === 'opacity') {
    return isRegisteredVar(value, new Set(['--ds-theme-surface-opacity'])) || numeric(value, 0.65, 1);
  }
  if (property === 'backdrop-filter') return isBackdropFilterValue(value);
  if (property === 'font-family') {
    const families = splitTopLevel(value, ',');
    return Boolean(families && families.length <= 4 && families.every(f => ALLOWED_FONT_FAMILIES.has(f.toLowerCase())));
  }
  if (property === 'font-size') return numeric(value, 12, 20, 'px');
  if (property === 'font-weight') return /^(?:400|500|600|700|normal|bold)$/i.test(value);
  if (property === 'line-height') return numeric(value, 1.1, 1.8);
  if (property === 'letter-spacing') return value === '0' || numeric(value, 0, 2, 'px');
  if (property === 'transition-duration') {
    const durations = splitTopLevel(value, ',');
    return Boolean(durations && durations.length <= 4 && durations.every(d => {
      if (d === '0') return true;
      if (/ms$/i.test(d)) return numeric(d.slice(0, -2), 0, 400);
      if (/s$/i.test(d)) return numeric(d.slice(0, -1), 0, 0.4);
      return false;
    }));
  }
  if (property === 'transition-property') {
    const props = splitTopLevel(value, ',');
    return Boolean(props && props.length <= 4 && props.every(p => TRANSITION_TARGETS.has(p.toLowerCase())));
  }
  return false;
}

class SafeCssParser {
  constructor(source) {
    this.source = source;
    this.index = 0;
    this.rules = [];
    this.declarationCount = 0;
    this.lineStarts = [0];
    for (let i = 0; i < source.length; i += 1) {
      if (source[i] === '\n') this.lineStarts.push(i + 1);
    }
  }

  pos(offset = this.index) {
    let lo = 0;
    let hi = this.lineStarts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (this.lineStarts[mid] <= offset) lo = mid;
      else hi = mid;
    }
    return { line: lo + 1, column: offset - this.lineStarts[lo] + 1 };
  }

  fail(code, msg, offset = this.index) {
    const { line, column } = this.pos(offset);
    throw new SafeCssValidationError(code, msg, line, column);
  }

  skipWs() {
    while (this.index < this.source.length && SAFE_WS.has(this.source[this.index])) this.index += 1;
  }

  parse() {
    this.skipWs();
    while (this.index < this.source.length) {
      this.parseRule();
      this.skipWs();
    }
    if (!this.rules.length) {
      this.fail('stylesheet/empty', 'Safe CSS 至少需要包含一条规则', 0);
    }
    return { rules: this.rules, ruleCount: this.rules.length, declarationCount: this.declarationCount };
  }

  parseRule() {
    const selOffset = this.index;
    while (this.index < this.source.length && this.source[this.index] !== '{') {
      const ch = this.source[this.index];
      if (ch === '}' || ch === ';' || ch === '@') {
        this.fail('syntax/rule', 'Safe CSS 仅允许普通样式规则（禁止 @ 规则）');
      }
      this.index += 1;
    }
    if (this.index >= this.source.length) {
      this.fail('syntax/block', 'Safe CSS 规则缺少左大括号', selOffset);
    }
    const prelude = this.source.slice(selOffset, this.index).trim();
    if (!prelude) this.fail('selector/empty', 'Safe CSS 选择器不能为空', selOffset);
    if (prelude.includes(',')) {
      this.fail('selector/list', 'Safe CSS 每条规则仅允许一个已注册选择器', selOffset);
    }
    const match = prelude.match(SIMPLE_SELECTOR_RE);
    if (!match || !PARTS.has(match[1]) || (match[2] && !STATES.has(match[2]))) {
      this.fail('selector/unsupported', `不支持的 Safe CSS 选择器：${prelude}`, selOffset);
    }
    this.index += 1;
    if (this.rules.length >= MAX_RULES) {
      this.fail('limit/rules', `Safe CSS 规则数量超过上限（${MAX_RULES}）`, selOffset);
    }
    const declarations = this.parseDeclarations();
    this.rules.push({
      selector: { part: match[1], state: match[2] || null, raw: prelude },
      declarations,
    });
  }

  parseDeclarations() {
    const seen = new Set();
    const list = [];
    while (true) {
      this.skipWs();
      if (this.index >= this.source.length) {
        this.fail('syntax/block', 'Safe CSS 规则缺少右大括号');
      }
      if (this.source[this.index] === '}') {
        if (!list.length) this.fail('declaration/empty', 'Safe CSS 规则不能为空');
        this.index += 1;
        return list;
      }
      const propOffset = this.index;
      while (this.index < this.source.length && this.source[this.index] !== ':') {
        const ch = this.source[this.index];
        if (ch === ';' || ch === '{' || ch === '}' || ch === '@' || ch === '!') {
          this.fail('syntax/declaration', 'Safe CSS 声明格式无效');
        }
        this.index += 1;
      }
      if (this.index >= this.source.length) {
        this.fail('syntax/declaration', 'Safe CSS 声明不完整', propOffset);
      }
      const prop = this.source.slice(propOffset, this.index).trim().toLowerCase();
      if (!PROPERTY_NAME_RE.test(prop)) this.fail('property/name', `无效 CSS 属性名：${prop}`, propOffset);
      if (!SAFE_PROPERTIES.has(prop)) this.fail('property/unsupported', `不允许的 CSS 属性：${prop}`, propOffset);
      if (seen.has(prop)) this.fail('property/duplicate', `同一规则重复声明属性：${prop}`, propOffset);
      seen.add(prop);

      this.index += 1;
      const valOffset = this.index;
      let depth = 0;
      while (this.index < this.source.length) {
        const ch = this.source[this.index];
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth < 0) this.fail('syntax/function', 'CSS 值包含未匹配的右括号');
        } else if ((ch === ';' || ch === '}') && depth === 0) break;
        if (ch === '{' || ch === '[' || ch === ']' || ch === '@' || ch === '!' || ch === '"' || ch === "'") {
          this.fail('value/token', `CSS 值包含禁止字符：${ch}`);
        }
        this.index += 1;
      }
      if (depth !== 0) this.fail('syntax/function', 'CSS 函数括号未闭合', valOffset);
      const val = this.source.slice(valOffset, this.index).trim();
      if (!val) this.fail('value/empty', `CSS 属性值不能为空：${prop}`, valOffset);
      if (val.length > MAX_VALUE_CHARACTERS) {
        this.fail('limit/value', `CSS 属性值超过 ${MAX_VALUE_CHARACTERS} 字符`, valOffset);
      }
      if (/\burl\s*\(/i.test(val)) {
        this.fail('value/url', 'Safe CSS 禁止使用 url()', valOffset);
      }
      if (!isValidValue(prop, val)) {
        this.fail('value/unsupported', `不允许的 CSS 属性值（${prop}: ${val}）`, valOffset);
      }
      list.push({ property: prop, value: val });
      this.declarationCount += 1;
      if (this.declarationCount > MAX_DECLARATIONS) {
        this.fail('limit/declarations', `Safe CSS 声明数超过上限（${MAX_DECLARATIONS}）`, propOffset);
      }
      if (this.source[this.index] === ';') this.index += 1;
    }
  }
}

function parseSafeCss(source, options = {}) {
  if (typeof source !== 'string') {
    throw new SafeCssValidationError('syntax/type', 'Safe CSS 内容必须是字符串');
  }
  const maxBytes = options.maxBytes ?? MAX_SAFE_CSS_BYTES;
  const bytes = Buffer.byteLength(source, 'utf8');
  if (bytes < 1 || bytes > maxBytes) {
    throw new SafeCssValidationError('limit/bytes', `Safe CSS 大小必须在 1 到 ${maxBytes} 字节之间`);
  }
  const badCtrl = source.search(FORBIDDEN_CONTROL);
  if (badCtrl !== -1) {
    new SafeCssParser(source).fail('syntax/control', 'Safe CSS 包含控制字符', badCtrl);
  }
  if (source.includes('/*') || source.includes('*/')) {
    const idx = source.includes('/*') ? source.indexOf('/*') : source.indexOf('*/');
    new SafeCssParser(source).fail('syntax/comment', 'Safe CSS 不允许注释', idx);
  }
  if (source.includes('\\')) {
    new SafeCssParser(source).fail('syntax/escape', 'Safe CSS 不允许反斜杠转义', source.indexOf('\\'));
  }
  return { bytes, ...new SafeCssParser(source).parse() };
}

export function validateSafeCss(source, options = {}) {
  const parsed = parseSafeCss(source, options);
  return Object.freeze({
    contract: 'dreamskin-safe-css/1',
    status: 'validated',
    bytes: parsed.bytes,
    ruleCount: parsed.ruleCount,
    declarationCount: parsed.declarationCount,
  });
}

export function compileSafeCss(source, options = {}) {
  const parsed = parseSafeCss(source, options);
  const compiled = [];
  const guard = ':not([id^="codex-tools-"])';
  const scopePrefix = 'html[data-codex-skin="active"] ';

  for (const { selector, declarations } of parsed.rules) {
    const { part, state } = selector;
    const pseudo = state ? `:${state}` : '';
    const scopedSelector = part === 'root'
      ? `html[data-codex-skin="active"][data-ds-part="root"]${pseudo}`
      : `${scopePrefix}[data-ds-part="${part}"]${guard}${pseudo}`;

    const declLines = [];
    for (const { property, value } of declarations) {
      declLines.push(`    ${property}: ${value} !important;`);
      if (property === 'background-color' && CORE_BACKGROUND_PARTS.has(part)) {
        declLines.push('    background-image: none !important;');
      }
    }
    compiled.push(`  ${scopedSelector} {\n${declLines.join('\n')}\n  }`);

    if (part === 'root') {
      const bridged = declarations.filter(d => [
        'background-color', 'color', 'font-family', 'font-size', 'font-weight', 'letter-spacing', 'line-height',
      ].includes(d.property));
      if (bridged.length) {
        const bodyLines = bridged.map(d => `    ${d.property}: ${d.value} !important;`).join('\n');
        compiled.push(`  html[data-codex-skin="active"] body {\n${bodyLines}\n  }`);
      }
    }

    if (part === 'composer-toolbar') {
      const colorDecl = declarations.find(d => d.property === 'color');
      if (colorDecl) {
        const ctrlSel = `${scopePrefix}[data-ds-part="composer-toolbar"]${guard}${pseudo} :where(button:not([class~="bg-token-foreground"]), button:not([class~="bg-token-foreground"]) *)${guard}`;
        compiled.push(`  ${ctrlSel} {\n    color: ${colorDecl.value} !important;\n  }`);
      }
    }
  }

  return `@layer ${RUNTIME_CASCADE_LAYER} {\n${compiled.join('\n')}\n}\n`;
}

export function validateUserCustomCss(source) {
  if (typeof source !== 'string') {
    return { ok: false, error: '自定义 CSS 必须是文本。' };
  }
  if (source.length > 8192) {
    return { ok: false, error: '自定义 CSS 长度不能超过 8192 个字符。' };
  }
  if (!source) return { ok: true, css: '' };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(source)) {
    return { ok: false, error: '自定义 CSS 包含非法控制字符。' };
  }
  if (/@import\b/i.test(source)) {
    return { ok: false, error: '出于安全考虑，自定义 CSS 禁止使用 @import。' };
  }
  if (/@charset\b/i.test(source)) {
    return { ok: false, error: '自定义 CSS 禁止使用 @charset。' };
  }
  if (/<\s*\/?\s*style\b/i.test(source)) {
    return { ok: false, error: '自定义 CSS 禁止包含 <style> 标签。' };
  }
  if (/\bexpression\s*\(|\bbehavior\s*:|-moz-binding\s*:/i.test(source)) {
    return { ok: false, error: '自定义 CSS 包含已禁用的危险属性或表达式。' };
  }
  const urlRe = /url\s*\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  let match;
  while ((match = urlRe.exec(source)) !== null) {
    const target = match[2].trim();
    if (/^(?:https?:|\/\/|javascript:|data:\s*text\/html)/i.test(target)) {
      return { ok: false, error: '自定义 CSS 的 url() 禁止引用外链或脚本资源。' };
    }
  }
  return { ok: true, css: source };
}

export function detectImageMime(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return '';
}

const BACKGROUND_MEDIA = new Map([
  ['background.webp', 'image/webp'],
  ['background.jpg', 'image/jpeg'],
  ['background.png', 'image/png'],
]);
const PAYLOAD_MEDIA = new Map([
  ['theme.json', 'application/json'],
  ...BACKGROUND_MEDIA,
  ['theme.css', 'text/css'],
  ['LICENSE.txt', 'text/plain'],
]);
const OFFICIAL_FILES = new Set(['manifest.json', 'manifest.sig', ...PAYLOAD_MEDIA.keys()]);
const LIMITS = {
  manifest: 65_536,
  theme: 65_536,
  simpleTheme: 1_048_576,
  css: 262_144,
  image: 10_485_760,
  license: 65_536,
  signature: 4_096,
};
const THEME_ID_RE = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const COLOR_RE = /^(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|#[0-9a-fA-F]{3,4}|rgb\(\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*\)|rgba\(\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*,\s*(0|1|1\.0|0?\.[0-9]{1,6})\s*\))$/;
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function decodeUtf8Json(buf, label) {
  let text;
  try { text = utf8Fatal.decode(buf); }
  catch { throw new Error(`${label} 不是有效的 UTF-8 编码。`); }
  if (text.includes('\0')) throw new Error(`${label} 包含非法空字符。`);
  try { return JSON.parse(text); }
  catch { throw new Error(`${label} 不是有效的 JSON。`); }
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function imageExtToMime(name) {
  if (/\.png$/i.test(name)) return 'image/png';
  if (/\.webp$/i.test(name)) return 'image/webp';
  if (/\.jpe?g$/i.test(name)) return 'image/jpeg';
  return '';
}

function validateThemeObject(theme, label, { allowExtraKeys = false } = {}) {
  if (!isPlainObject(theme)) throw new Error(`${label} 必须是 JSON 对象。`);
  if (theme.schemaVersion !== 1) throw new Error(`${label} 的 schemaVersion 必须为 1。`);
  if (typeof theme.name !== 'string' || !theme.name.trim() || theme.name.length > 80 || CONTROL_PATTERN.test(theme.name)) {
    throw new Error(`${label} 缺少有效的主题名称。`);
  }
  if (typeof theme.image !== 'string' || !theme.image || CONTROL_PATTERN.test(theme.image)) {
    throw new Error(`${label} 缺少有效的背景图文件名。`);
  }
  if (!allowExtraKeys && (typeof theme.id !== 'string' || theme.id.length < 3 || theme.id.length > 64 || !THEME_ID_RE.test(theme.id))) {
    throw new Error(`${label} 的主题 ID 格式无效。`);
  }
  if (theme.appearance !== undefined && !['auto', 'light', 'dark'].includes(theme.appearance)) {
    throw new Error(`${label} 的 appearance 字段不支持。`);
  }
  if (theme.art !== undefined) {
    if (!isPlainObject(theme.art)) throw new Error(`${label}.art 必须是对象。`);
    for (const k of ['focusX', 'focusY']) {
      if (theme.art[k] !== undefined && (typeof theme.art[k] !== 'number' || !Number.isFinite(theme.art[k]) || theme.art[k] < 0 || theme.art[k] > 1)) {
        throw new Error(`${label}.art.${k} 必须在 0 到 1 之间。`);
      }
    }
    if (theme.art.zoom !== undefined && (typeof theme.art.zoom !== 'number' || !Number.isFinite(theme.art.zoom) || theme.art.zoom < 1 || theme.art.zoom > 2)) {
      throw new Error(`${label}.art.zoom 必须在 1 到 2 之间。`);
    }
    if (theme.art.safeArea !== undefined && !['left', 'right', 'none'].includes(theme.art.safeArea)) {
      throw new Error(`${label}.art.safeArea 不支持。`);
    }
  }
  if (theme.colors !== undefined) {
    if (!isPlainObject(theme.colors)) throw new Error(`${label}.colors 必须是对象。`);
    for (const [k, v] of Object.entries(theme.colors)) {
      if (typeof v !== 'string' || v.length > 64 || !COLOR_RE.test(v)) {
        throw new Error(`${label}.colors.${k} 颜色格式无效。`);
      }
    }
  }
  return theme;
}

export function validateThemePackageEntries(entriesMap) {
  if (!(entriesMap instanceof Map) || entriesMap.size === 0) {
    throw new Error('主题包内容为空。');
  }
  const names = [...entriesMap.keys()].sort();
  if (entriesMap.has('manifest.json')) {
    // Official DreamSkin package format
    for (const name of names) {
      if (!OFFICIAL_FILES.has(name)) {
        throw new Error(`官方主题包包含未注册的文件：${name}`);
      }
      const data = entriesMap.get(name);
      const limit = name === 'manifest.json' ? LIMITS.manifest
        : name === 'theme.json' ? LIMITS.theme
        : name === 'theme.css' ? LIMITS.css
        : name === 'LICENSE.txt' ? LIMITS.license
        : name === 'manifest.sig' ? LIMITS.signature
        : LIMITS.image;
      if (!data.length || data.length > limit) {
        throw new Error(`主题包文件大小超出限制：${name}`);
      }
    }

    const manifest = decodeUtf8Json(entriesMap.get('manifest.json'), 'manifest.json');
    if (!isPlainObject(manifest)) throw new Error('manifest.json 必须是 JSON 对象。');
    if (manifest.packageVersion !== 1) throw new Error('manifest.json 的 packageVersion 不受支持。');
    if (manifest.skinApiVersion !== 1) throw new Error('manifest.json 的 skinApiVersion 不受支持。');
    if (typeof manifest.themeId !== 'string' || manifest.themeId.length < 3 || manifest.themeId.length > 64 || !THEME_ID_RE.test(manifest.themeId)) {
      throw new Error('manifest.json 的 themeId 格式无效。');
    }
    if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
      throw new Error('manifest.json 的 version 必须是有效版本号。');
    }
    // Accept any non-empty subset of ['macos', 'windows'] so macOS-tagged DreamSkin
    // community themes using the shared CSS contract also install cleanly on Windows.
    if (
      !Array.isArray(manifest.platforms) ||
      manifest.platforms.length < 1 ||
      manifest.platforms.some(p => p !== 'macos' && p !== 'windows')
    ) {
      throw new Error('manifest.json 的 platforms 字段无效。');
    }
    if (
      !isPlainObject(manifest.publisher) ||
      typeof manifest.publisher.displayName !== 'string' ||
      !manifest.publisher.displayName.trim() ||
      CONTROL_PATTERN.test(manifest.publisher.displayName)
    ) {
      throw new Error('manifest.json 缺少有效的发布者信息。');
    }
    if (typeof manifest.license !== 'string' || !manifest.license.trim() || CONTROL_PATTERN.test(manifest.license)) {
      throw new Error('manifest.json 缺少有效的许可证声明。');
    }
    if (manifest.provenance !== undefined) {
      if (!isPlainObject(manifest.provenance) || typeof manifest.provenance.summary !== 'string' || PROVENANCE_CONTROL_PATTERN.test(manifest.provenance.summary)) {
        throw new Error('manifest.json 的 provenance 字段无效。');
      }
    }
    if (!Array.isArray(manifest.files) || manifest.files.length < 2 || manifest.files.length > 8) {
      throw new Error('manifest.json 的 files 清单无效。');
    }

    const declaredFiles = new Map();
    for (const entry of manifest.files) {
      if (!isPlainObject(entry) || typeof entry.path !== 'string' || !PAYLOAD_MEDIA.has(entry.path)) {
        throw new Error('manifest.json 包含不支持的文件声明。');
      }
      if (declaredFiles.has(entry.path)) throw new Error(`manifest.json 重复声明文件：${entry.path}`);
      if (entry.mediaType !== PAYLOAD_MEDIA.get(entry.path)) {
        throw new Error(`manifest.json 的 mediaType 与文件不匹配：${entry.path}`);
      }
      if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
        throw new Error(`manifest.json 的校验信息无效：${entry.path}`);
      }
      declaredFiles.set(entry.path, entry);
    }

    const actualPayload = names.filter(n => n !== 'manifest.json' && n !== 'manifest.sig');
    if (actualPayload.length !== declaredFiles.size || actualPayload.some(n => !declaredFiles.has(n))) {
      throw new Error('主题包实际文件与 manifest.json 声明不一致。');
    }
    for (const [fileName, meta] of declaredFiles) {
      const data = entriesMap.get(fileName);
      if (data.length !== meta.bytes) throw new Error(`文件大小与 manifest.json 不一致：${fileName}`);
      if (sha256Hex(data) !== meta.sha256) throw new Error(`文件 SHA-256 校验失败：${fileName}`);
    }

    const backgrounds = [...declaredFiles.keys()].filter(n => BACKGROUND_MEDIA.has(n));
    if (!declaredFiles.has('theme.json') || backgrounds.length !== 1) {
      throw new Error('官方主题包必须包含 theme.json 和恰好一张背景图。');
    }
    const backgroundName = backgrounds[0];
    const themeJson = validateThemeObject(decodeUtf8Json(entriesMap.get('theme.json'), 'theme.json'), 'theme.json');
    if (manifest.themeId !== themeJson.id) {
      throw new Error('manifest.json 的 themeId 与 theme.json 的 id 不一致。');
    }
    if (themeJson.image !== backgroundName) {
      throw new Error('theme.json 的 image 与主题包背景图文件名不一致。');
    }

    const imageBytes = entriesMap.get(backgroundName);
    const detectedMime = detectImageMime(imageBytes);
    const expectedMime = BACKGROUND_MEDIA.get(backgroundName);
    if (detectedMime !== expectedMime) {
      throw new Error(`背景图内容与扩展名不匹配：${backgroundName}`);
    }

    let safeCssRaw = '';
    let safeCssCompiled = '';
    if (entriesMap.has('theme.css')) {
      try { safeCssRaw = utf8Fatal.decode(entriesMap.get('theme.css')); }
      catch { throw new Error('theme.css 不是有效的 UTF-8 编码。'); }
      safeCssCompiled = compileSafeCss(safeCssRaw);
    }

    return {
      format: 'official',
      id: manifest.themeId,
      name: themeJson.name.trim(),
      author: manifest.publisher.displayName.trim(),
      version: manifest.version,
      license: manifest.license.trim(),
      imageName: backgroundName,
      imageBytes,
      imageMime: expectedMime,
      themeJson,
      safeCssRaw,
      safeCssCompiled,
      manifest,
    };
  }

  // Simplified local ZIP format: theme.json + background image + optional theme.css + optional LICENSE.txt
  if (!entriesMap.has('theme.json')) {
    throw new Error('主题包缺少 theme.json 文件。');
  }
  const themeBuf = entriesMap.get('theme.json');
  if (!themeBuf.length || themeBuf.length > LIMITS.simpleTheme) {
    throw new Error('theme.json 文件大小超出限制。');
  }
  const themeJson = validateThemeObject(decodeUtf8Json(themeBuf, 'theme.json'), 'theme.json', { allowExtraKeys: true });
  const imageName = themeJson.image;
  const expectedMime = imageExtToMime(imageName);
  if (!expectedMime || !entriesMap.has(imageName)) {
    throw new Error(`简化主题包缺少指定的背景图（支持 PNG/JPG/WebP）：${imageName}`);
  }
  const allowed = new Set(['theme.json', imageName]);
  if (entriesMap.has('theme.css')) allowed.add('theme.css');
  if (entriesMap.has('LICENSE.txt')) allowed.add('LICENSE.txt');
  for (const name of names) {
    if (!allowed.has(name)) {
      throw new Error(`简化主题包包含未知文件：${name}`);
    }
  }
  const imageBytes = entriesMap.get(imageName);
  if (!imageBytes.length || imageBytes.length > LIMITS.image) {
    throw new Error('背景图大小超出 10 MB 限制。');
  }
  const detectedMime = detectImageMime(imageBytes);
  if (detectedMime !== expectedMime) {
    throw new Error(`背景图内容与扩展名不匹配：${imageName}`);
  }
  let safeCssRaw = '';
  let safeCssCompiled = '';
  if (entriesMap.has('theme.css')) {
    const cssBuf = entriesMap.get('theme.css');
    if (!cssBuf.length || cssBuf.length > LIMITS.css) {
      throw new Error('theme.css 文件大小超出限制。');
    }
    try { safeCssRaw = utf8Fatal.decode(cssBuf); }
    catch { throw new Error('theme.css 不是有效的 UTF-8 编码。'); }
    safeCssCompiled = compileSafeCss(safeCssRaw);
  }

  return {
    format: 'simple',
    id: typeof themeJson.id === 'string' && THEME_ID_RE.test(themeJson.id) ? themeJson.id : '',
    name: themeJson.name.trim(),
    author: typeof themeJson.author === 'string' && themeJson.author.trim() ? themeJson.author.trim().slice(0, 80) : '本地导入',
    version: typeof themeJson.version === 'string' && themeJson.version.trim() ? themeJson.version.trim().slice(0, 32) : '1.0.0',
    license: 'Local',
    imageName,
    imageBytes,
    imageMime: expectedMime,
    themeJson,
    safeCssRaw,
    safeCssCompiled,
    manifest: null,
  };
}
