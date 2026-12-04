// 皮肤包：清单校验、补充样式过滤、zip 读写、主题样式生成。
// 纯函数，不碰文件系统；目录布局由 app-server 负责。
import zlib from 'node:zlib';

export const SKIN_FORMAT = 'tingchao-skin';
export const SKIN_FORMAT_VERSION = 1;
export const MAX_SKIN_ZIP_BYTES = 2 * 1024 * 1024;
export const MAX_SKIN_UNPACKED_BYTES = 5 * 1024 * 1024;
export const MAX_SKIN_FILES = 20;
export const MAX_STYLE_BYTES = 20 * 1024;
export const MAX_PREVIEW_BYTES = 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;

export interface SkinManifest {
  format: typeof SKIN_FORMAT;
  formatVersion: number;
  id: string;
  name: string;
  author?: string;
  /** 一句话说明，显示在设置页 */
  description?: string;
  version: string;
  minAppVersion?: string;
  tokens: Record<string, string>;
}

export interface SkinFile {
  manifest: SkinManifest;
  /** 补充样式，已过滤；没有则为 null */
  style: string | null;
  /** 预览图 PNG；没有则为 null */
  preview: Buffer | null;
}

export type TokenKind = 'color' | 'color-or-gradient' | 'color-or-alpha' | 'px' | 'shadow';

/** 皮肤可以改的全部变量。键名即 CSS 变量名（不含 --）。 */
export const TOKENS: Record<string, TokenKind> = {
  bg: 'color', panel: 'color', ink: 'color', 'ink-soft': 'color', 'ink-faint': 'color',
  line: 'color', 'line-strong': 'color',
  accent: 'color', 'accent-deep': 'color', 'accent-soft': 'color', 'on-accent': 'color',
  teal: 'color', red: 'color', 'red-soft': 'color', orange: 'color', 'orange-soft': 'color',
  gold: 'color', 'gold-soft': 'color',
  'accent-gradient': 'color-or-gradient', 'cover-gradient': 'color-or-gradient',
  overlay: 'color-or-alpha', 'toast-bg': 'color-or-alpha',
  radius: 'px', 'shadow-sm': 'shadow', 'shadow-md': 'shadow',
};

const TOKEN_TYPE_NAMES: Record<TokenKind, string> = {
  'color': '颜色（如 #1d5fa6）',
  'color-or-gradient': '颜色或 linear-gradient 渐变',
  'color-or-alpha': '颜色或带透明度的 rgba(...)',
  'px': '像素尺寸（如 12px）',
  'shadow': '阴影',
};

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RGBA_COLOR = /^rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)$/;
const GRADIENT = new RegExp(
  '^linear-gradient\\(\\s*(?:to\\s+(?:left|right|top|bottom)(?:\\s+(?:left|right|top|bottom))?|\\d{1,3}deg)\\s*,\\s*'
  + '(?:#[0-9a-fA-F]{3,8}(?:\\s+\\d{1,3}%)?\\s*,\\s*)*#[0-9a-fA-F]{3,8}(?:\\s+\\d{1,3}%)?\\s*\\)$',
);
const PX_VALUE = /^\d{1,2}(?:\.\d)?px$/;
const SHADOW_VALUE = /^[\d\s.,%#()a-z-]+$/i;
const SKIN_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;
const VERSION_TEXT = /^[\w.+-]{1,20}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function matchesKind(kind: TokenKind, value: string): boolean {
  switch (kind) {
    case 'color': return HEX_COLOR.test(value);
    case 'color-or-gradient': return HEX_COLOR.test(value) || GRADIENT.test(value);
    case 'color-or-alpha': return HEX_COLOR.test(value) || RGBA_COLOR.test(value);
    case 'px': return PX_VALUE.test(value);
    case 'shadow': return SHADOW_VALUE.test(value) && !/\burl\s*\(/i.test(value);
  }
}

export interface ManifestCheck {
  ok: boolean;
  /** 给用户看的中文错误，按出现顺序 */
  errors: string[];
  manifest: SkinManifest | null;
}

export function validateManifest(input: unknown): ManifestCheck {
  const errors: string[] = [];
  const m = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (m.format !== SKIN_FORMAT) errors.push(`format 必须是「${SKIN_FORMAT}」`);
  if (m.formatVersion !== SKIN_FORMAT_VERSION) errors.push(`formatVersion 必须是 ${SKIN_FORMAT_VERSION}`);

  const id = typeof m.id === 'string' ? m.id : '';
  if (!SKIN_ID.test(id) || id === 'default') errors.push('id 只能包含小写字母、数字和连字符，2～40 个字符，且不能用 default');

  const name = typeof m.name === 'string' ? m.name.trim() : '';
  if (!name || name.length > 40) errors.push('name 必须是 1～40 个字符');
  const version = typeof m.version === 'string' ? m.version : '';
  if (!VERSION_TEXT.test(version)) errors.push('version 必须是版本号，如 1.0.0');
  if (m.author !== undefined && (typeof m.author !== 'string' || m.author.length > 40)) errors.push('author 最多 40 个字符');
  if (m.description !== undefined && (typeof m.description !== 'string' || m.description.length > 120)) errors.push('description 最多 120 个字符');
  if (m.minAppVersion !== undefined && (typeof m.minAppVersion !== 'string' || !VERSION_TEXT.test(m.minAppVersion))) {
    errors.push('minAppVersion 必须是版本号，如 2.3.0');
  }

  const tokens: Record<string, string> = {};
  const raw = m.tokens;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('tokens 必须是对象');
  } else {
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length === 0) errors.push('tokens 至少要写一个变量');
    for (const [key, value] of entries) {
      const kind = TOKENS[key];
      if (!kind) { errors.push(`tokens.${key} 不是皮肤可以改的变量`); continue; }
      if (typeof value !== 'string' || value.length > 200) { errors.push(`tokens.${key} 的值必须是简短的文本`); continue; }
      const v = value.trim();
      if (!matchesKind(kind, v)) { errors.push(`tokens.${key} 的值「${v.slice(0, 40)}」不是合法的${TOKEN_TYPE_NAMES[kind]}`); continue; }
      tokens[key] = v;
    }
  }

  if (errors.length) return { ok: false, errors, manifest: null };
  return {
    ok: true,
    errors: [],
    manifest: {
      format: SKIN_FORMAT,
      formatVersion: SKIN_FORMAT_VERSION,
      id,
      name,
      version,
      ...(typeof m.author === 'string' && m.author ? { author: m.author } : {}),
      ...(typeof m.description === 'string' && m.description.trim() ? { description: m.description.trim() } : {}),
      ...(typeof m.minAppVersion === 'string' ? { minAppVersion: m.minAppVersion } : {}),
      tokens,
    },
  };
}

/** 版本比较：a < b 返回负数。只比较数字段，遇到非数字段按 0 处理。 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

const FORBIDDEN_IN_STYLE: [RegExp, string][] = [
  [/@import/i, '@import'],
  [/url\s*\(/i, 'url(...)'],
  [/expression\s*\(/i, 'expression('],
  [/behavior\s*:|-moz-binding/i, 'behavior'],
  [/javascript:/i, 'javascript:'],
  [/[<>]/, '尖括号'],
  [/@(charset|namespace|document)\b/i, '@charset / @namespace / @document'],
];

export interface StyleCheck {
  css: string | null;
  error: string | null;
}

/** 补充样式只允许改外观。外部引用、导入、脚本类写法一律整体拒绝，不做局部清洗。 */
export function sanitizeStyleCss(css: string): StyleCheck {
  if (Buffer.byteLength(css, 'utf8') > MAX_STYLE_BYTES) return { css: null, error: `style.css 超过 ${MAX_STYLE_BYTES / 1024} KB` };
  if (css.includes('\0')) return { css: null, error: 'style.css 含有无效字符' };
  for (const [re, label] of FORBIDDEN_IN_STYLE) {
    if (re.test(css)) return { css: null, error: `style.css 不允许出现 ${label}` };
  }
  return { css, error: null };
}

// ---------- zip ----------
// 只实现皮肤包需要的子集：解包支持存储与 deflate 两种压缩，不支持 zip64；打包只用存储方式。

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

export interface ZipEntries {
  /** 路径 → 内容 */
  files: Record<string, Buffer>;
  error: string | null;
}

function normalizeZipName(name: string): string | null {
  // 统一用 / 分隔；拒绝绝对路径、上级目录和盘符
  const n = name.replace(/\\/g, '/');
  if (!n || n.startsWith('/') || /^[a-zA-Z]:/.test(n)) return null;
  const parts = n.split('/');
  if (parts.some((p) => p === '..')) return null;
  return parts.filter(Boolean).join('/');
}

export function readZip(buf: Buffer): ZipEntries {
  const files: Record<string, Buffer> = {};
  if (buf.length < 22) return { files, error: '不是有效的 zip 文件' };
  // 从尾部找中央目录结束记录，注释最长 65535 字节
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) return { files, error: '不是有效的 zip 文件' };
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return { files, error: 'zip 文件过大或不支持（zip64）' };
  if (total > MAX_SKIN_FILES) return { files, error: `zip 里的文件超过 ${MAX_SKIN_FILES} 个` };

  let p = cdOffset;
  let sum = 0;
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL_SIG) return { files, error: 'zip 的目录结构已损坏' };
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const packed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = normalizeZipName(buf.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
    p += 46 + nameLen + extraLen + commentLen;
    if (!name) return { files, error: 'zip 里含有不安全的路径' };
    if (name.endsWith('/')) continue; // 目录项
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOCAL_SIG) return { files, error: `zip 里的 ${name} 已损坏` };
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const data = buf.subarray(dataStart, dataStart + packed);
    let out: Buffer;
    if (method === 0) out = data;
    else if (method === 8) {
      try { out = zlib.inflateRawSync(data); } catch { return { files, error: `zip 里的 ${name} 解压失败` }; }
    } else return { files, error: `zip 里的 ${name} 用了不支持的压缩方式` };
    if (out.length !== size) return { files, error: `zip 里的 ${name} 大小不符` };
    if (crc32(out) !== crc) return { files, error: `zip 里的 ${name} 校验失败` };
    sum += out.length;
    if (sum > MAX_SKIN_UNPACKED_BYTES) return { files, error: `解压后超过 ${MAX_SKIN_UNPACKED_BYTES / 1024 / 1024} MB` };
    if (files[name]) return { files, error: `zip 里有两个同名的 ${name}` };
    files[name] = out;
  }
  return { files, error: null };
}

export interface SkinImport {
  skin: SkinFile | null;
  errors: string[];
}

/** 把 zip 内容解析成皮肤。zip 里的文件可以直接放在根目录，也可以都装在同一个顶层文件夹里。 */
export function importSkinArchive(buf: Buffer, appVersion: string): SkinImport {
  if (buf.length > MAX_SKIN_ZIP_BYTES) return { skin: null, errors: [`皮肤包超过 ${MAX_SKIN_ZIP_BYTES / 1024 / 1024} MB`] };
  const { files, error } = readZip(buf);
  if (error) return { skin: null, errors: [error] };
  const names = Object.keys(files);
  if (!names.length) return { skin: null, errors: ['皮肤包是空的'] };

  const flat: Record<string, Buffer> = {};
  const tops = new Set(names.map((n) => n.split('/')[0]));
  const singleFolder = tops.size === 1 && names.every((n) => n.includes('/'));
  for (const n of names) {
    const rel = singleFolder ? n.slice(n.indexOf('/') + 1) : n;
    if (!rel) return { skin: null, errors: ['皮肤包的目录结构不对'] };
    flat[rel] = files[n];
  }

  const manifestBuf = flat['skin.json'];
  if (!manifestBuf) return { skin: null, errors: ['皮肤包里没有 skin.json'] };
  if (manifestBuf.length > MAX_MANIFEST_BYTES) return { skin: null, errors: ['skin.json 过大'] };
  let parsed: unknown;
  try { parsed = JSON.parse(manifestBuf.toString('utf8')); } catch { return { skin: null, errors: ['skin.json 不是合法的 JSON'] }; }

  const errors: string[] = [];
  const check = validateManifest(parsed);
  errors.push(...check.errors);
  for (const n of Object.keys(flat)) {
    if (!['skin.json', 'style.css', 'preview.png'].includes(n)) errors.push(`皮肤包里有不支持的文件：${n}`);
  }

  let style: string | null = null;
  if (flat['style.css']) {
    const sc = sanitizeStyleCss(flat['style.css'].toString('utf8'));
    if (sc.error) errors.push(sc.error); else style = sc.css;
  }
  let preview: Buffer | null = null;
  if (flat['preview.png']) {
    if (flat['preview.png'].length > MAX_PREVIEW_BYTES) errors.push('preview.png 超过 1 MB');
    else if (!flat['preview.png'].subarray(0, 8).equals(PNG_SIGNATURE)) errors.push('preview.png 不是 PNG 图片');
    else preview = flat['preview.png'];
  }
  if (check.manifest?.minAppVersion && compareVersions(appVersion, check.manifest.minAppVersion) < 0) {
    errors.push(`这款皮肤需要听潮 ${check.manifest.minAppVersion} 或更高版本`);
  }
  if (errors.length || !check.manifest) return { skin: null, errors };
  return { skin: { manifest: check.manifest, style, preview }, errors: [] };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 打包成 zip（存储方式，不压缩）：皮肤包很小，换来的是零依赖和可读的实现。 */
export function buildZip(files: Record<string, Buffer>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const dosTime = ((12 << 11) | (0 << 5) | 0) & 0xffff; // 固定时间戳，保证同样的内容得到同样的包
  const dosDate = (((2026 - 1980) << 9) | (1 << 5) | 1) & 0xffff;
  for (const [name, data] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(LOCAL_SIG, 0);
    lh.writeUInt16LE(20, 4);            // 版本
    lh.writeUInt16LE(0x0800, 6);        // 文件名用 UTF-8
    lh.writeUInt16LE(0, 8);             // 存储方式
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(CENTRAL_SIG, 0);
    ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(0, 10); ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    local.push(lh, nameBuf, data);
    central.push(ch, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  const count = Object.keys(files).length;
  eocd.writeUInt16LE(count, 8); eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, eocd]);
}

/** 由清单生成主题样式：只做变量赋值，挂在页面根元素的皮肤标记下。 */
export function themeCss(manifest: SkinManifest): string {
  const body = Object.entries(manifest.tokens)
    .map(([k, v]) => `  --${k}: ${v};`)
    .join('\n');
  return `:root[data-skin="${manifest.id}"] {\n${body}\n}\n`;
}
