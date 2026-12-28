import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_EOCD_SCAN = 65557; // 22 + 65535 comment
const CONTROL_RE = /[\u0000-\u001f\u007f]/u;

// Precomputed IEEE 802.3 CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let j = 0; j < 8; j += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function findEocd(buf) {
  const minOffset = Math.max(0, buf.length - MAX_EOCD_SCAN);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) !== EOCD_SIG) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buf.length) return i;
  }
  return -1;
}

function normalizeRawEntryName(rawName) {
  if (typeof rawName !== 'string' || !rawName) {
    throw new Error('ZIP 包含无效文件名。');
  }
  if (CONTROL_RE.test(rawName)) {
    throw new Error('ZIP 文件名包含控制字符。');
  }
  if (rawName.includes('\\') || /^[a-zA-Z]:/.test(rawName) || rawName.startsWith('/')) {
    throw new Error(`ZIP 包含不安全路径：${rawName}`);
  }
  const parts = rawName.split('/');
  for (const part of parts) {
    if (part === '..' || part === '.') {
      throw new Error(`ZIP 包含路径穿越条目：${rawName}`);
    }
  }
  return rawName;
}

export function extractZipEntries(
  input,
  {
    maxEntries = 32,
    maxEntryBytes = 12 * 1024 * 1024,
    maxTotalBytes = 20 * 1024 * 1024,
  } = {},
) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 22) {
    throw new Error('ZIP 文件过小或已损坏。');
  }

  const eocdOffset = findEocd(buf);
  if (eocdOffset < 0) {
    throw new Error('未找到 ZIP 中央目录结束标记，文件可能已损坏。');
  }

  const diskNo = buf.readUInt16LE(eocdOffset + 4);
  const cdDiskNo = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    diskNo === 0xffff || cdDiskNo === 0xffff ||
    entriesOnDisk === 0xffff || totalEntries === 0xffff ||
    cdSize === 0xffffffff || cdOffset === 0xffffffff
  ) {
    throw new Error('不支持 ZIP64 格式的主题包。');
  }
  if (diskNo !== 0 || cdDiskNo !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('不支持分卷 ZIP 文件。');
  }
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP 条目数量超过上限（最多 ${maxEntries} 个）。`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('ZIP 中央目录偏移超出文件范围。');
  }

  const rawEntries = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error('ZIP 中央目录记录损坏。');
    }
    const bitFlag = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdOffset + cdSize) {
      throw new Error('ZIP 中央目录条目越界。');
    }

    const nameBytes = buf.subarray(cursor + 46, cursor + 46 + nameLen);
    const rawName = nameBytes.toString('utf8');
    cursor = recordEnd;

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error('不支持 ZIP64 条目。');
    }

    if ((bitFlag & 1) !== 0) {
      throw new Error('不支持加密的 ZIP 主题包。');
    }

    // Reject Unix symlinks (S_IFLNK = 0o120000)
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`ZIP 不允许包含符号链接：${rawName}`);
    }

    const normalized = normalizeRawEntryName(rawName);
    if (normalized.endsWith('/') || normalized.startsWith('__MACOSX/') || normalized === '__MACOSX') {
      continue;
    }

    if (method !== 0 && method !== 8) {
      throw new Error(`ZIP 使用了不支持的压缩方式（${method}）：${normalized}`);
    }
    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`ZIP 文件超出单文件大小上限：${normalized}`);
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new Error(`ZIP 本地文件头损坏：${normalized}`);
    }

    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length || dataEnd > cdOffset) {
      throw new Error(`ZIP 文件数据越界：${normalized}`);
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compressedSlice);
    } else {
      try {
        data = inflateRawSync(compressedSlice, { maxOutputLength: maxEntryBytes });
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(String(err?.message))) {
          throw new Error(`ZIP 解压后超出大小上限：${normalized}`);
        }
        throw new Error(`ZIP 解压失败（${normalized}）：${err?.message || '数据损坏'}`);
      }
    }

    if (data.length > maxEntryBytes) {
      throw new Error(`ZIP 解压后超出单文件大小上限：${normalized}`);
    }
    if (data.length !== uncompressedSize) {
      throw new Error(`ZIP 文件大小校验失败：${normalized}`);
    }
    totalUncompressed += data.length;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error('ZIP 解压后总大小超出安全上限。');
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP 文件 CRC-32 校验失败：${normalized}`);
    }

    rawEntries.push({ name: normalized, data });
  }

  if (!rawEntries.length) {
    throw new Error('ZIP 主题包为空。');
  }

  // Strip one shared top-level folder prefix if every file lives inside the same directory.
  const firstSlashSet = new Set();
  let allHaveOnePrefix = true;
  for (const entry of rawEntries) {
    const idx = entry.name.indexOf('/');
    if (idx <= 0) {
      allHaveOnePrefix = false;
      break;
    }
    firstSlashSet.add(entry.name.slice(0, idx));
    if (firstSlashSet.size > 1) {
      allHaveOnePrefix = false;
      break;
    }
  }
  const sharedPrefix = allHaveOnePrefix && firstSlashSet.size === 1
    ? `${[...firstSlashSet][0]}/`
    : '';

  const out = new Map();
  for (const entry of rawEntries) {
    const finalName = sharedPrefix ? entry.name.slice(sharedPrefix.length) : entry.name;
    if (!finalName || finalName.includes('/') || finalName === '.' || finalName === '..') {
      throw new Error(`ZIP 不支持多层嵌套目录：${entry.name}`);
    }
    if (out.has(finalName)) {
      throw new Error(`ZIP 包含重复文件：${finalName}`);
    }
    out.set(finalName, entry.data);
  }
  return out;
}

export function createZipArchive(entries) {
  const list = entries instanceof Map ? [...entries.entries()] : [...entries];
  const localChunks = [];
  const cdChunks = [];
  let offset = 0;

  for (const [name, content] of list) {
    const nameBuf = Buffer.from(String(name), 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const crc = crc32(dataBuf);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(0, 8); // STORE
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0, 12); // mod date
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len
    localChunks.push(lfh, nameBuf, dataBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(CD_SIG, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(0, 10); // STORE
    cdh.writeUInt16LE(0, 12); // mod time
    cdh.writeUInt16LE(0, 14); // mod date
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(dataBuf.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk number
    cdh.writeUInt16LE(0, 36); // internal attr
    cdh.writeUInt32LE(0, 38); // external attr
    cdh.writeUInt32LE(offset, 42);
    cdChunks.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(list.length, 8);
  eocd.writeUInt16LE(list.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}
