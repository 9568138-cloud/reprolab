// 读 zip：复现包是「store（不压缩）」写的，但别人可能用资源管理器重新打包成 deflate，
// 所以两种都支持——store 直接切片，deflate 走浏览器/Node 自带的 DecompressionStream（零依赖）。
// 只解析中央目录（权威尺寸），不依赖本地头里的字段。

const EOCD = 0x06054b50;
const CEN = 0x02014b50;
const basename = (name) => name.split(/[\\/]/).at(-1).toLowerCase();
const REQUIRED_EVIDENCE = ['data.csv', 'plan.json', 'run.json', 'meta.json'];
const REPORT_EVIDENCE = ['claims.json', 'report.md'];

/** @param {Uint8Array|ArrayBuffer} input @returns {Promise<Map<string, Uint8Array>>} 文件名 → 字节 */
export async function readZip(input, { uniqueBasenames = [], entryCounts, validatePath } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let eocd = -1;
  const min = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= min; i -= 1) {
    if (view.getUint32(i, true) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是 zip 文件（找不到目录尾部）');

  const count = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  const files = new Map();
  const unique = new Set(uniqueBasenames.map(basename));
  const seen = new Set();
  const entries = [];

  let p = cdOffset;
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== CEN) throw new Error('zip 目录结构异常');
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > bytes.length) throw new Error('zip 目录结构异常');
    const nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
    const name = new TextDecoder('utf-8', { fatal: !!validatePath, ignoreBOM: !!validatePath }).decode(nameBytes);
    if (!/[\\/]$/.test(name)) {
      const base = basename(name);
      if (entryCounts) entryCounts.set(base, (entryCounts.get(base) || 0) + 1);
      if (unique.has(base)) {
        if (seen.has(base)) throw new Error(`证据文件重复：${base}`);
        seen.add(base);
      }
    }
    entries.push({ name, nameBytes, method, compSize, localOffset });
    p = next;
  }

  for (const { name } of entries) validatePath?.(name);
  for (const { name, nameBytes, method, compSize, localOffset } of entries) {
    if (!/[\\/]$/.test(name)) {
      if (localOffset + 30 > bytes.length) throw new Error(`zip 条目越界：${name}`);
      const lNameLen = view.getUint16(localOffset + 26, true);
      const lExtraLen = view.getUint16(localOffset + 28, true);
      const start = localOffset + 30 + lNameLen + lExtraLen;
      if (validatePath && (view.getUint32(localOffset, true) !== 0x04034b50 || lNameLen !== nameBytes.length ||
          nameBytes.some((byte, j) => byte !== bytes[localOffset + 30 + j]) || start + compSize > cdOffset)) {
        throw new Error('zip 本地条目路径或数据范围与目录不一致');
      }
      const raw = bytes.subarray(start, start + compSize);
      if (method === 0) files.set(name, raw);
      else if (method === 8) files.set(name, await inflateRaw(raw));
      else throw new Error(`不支持的压缩方式 ${method}（${name}）`);
    }
  }
  return files;
}

/** 证据必须共同位于 ZIP 根目录或同一个单层包装目录。 */
export async function readReproduceArchive(input) {
  const counts = new Map();
  const paths = new Map();
  const entries = await readZip(input, {
    uniqueBasenames: REQUIRED_EVIDENCE,
    entryCounts: counts,
    validatePath(name) {
      const directory = name.endsWith('/');
      const path = directory ? name.slice(0, -1) : name;
      const parts = path.split('/');
      if (parts.some((part) => !part || /[. ]$/.test(part) || /[\\:\x00-\x1f\x7f]/.test(part))) {
        throw new Error('ZIP 条目路径无效：' + name);
      }
      // 保留原始拼写，用 NFC 和现有大小写规则登记目录与文件。
      let siblings = paths;
      for (const [i, part] of parts.entries()) {
        const explicit = i === parts.length - 1;
        const isDirectory = !explicit || directory;
        const key = part.normalize('NFC').toLowerCase().normalize('NFC');
        let node = siblings.get(key);
        if (node) {
          if (isDirectory !== node.directory) {
            throw new Error('ZIP 文件与目录路径冲突：' + node.name + '、' + name);
          }
          if (isDirectory && part !== node.part) {
            const reason = part.toLowerCase() === node.part.toLowerCase()
              ? '大小写不一致' : '经 Unicode NFC 规范化后冲突';
            throw new Error('ZIP 目录路径' + reason + '：' + node.name + '、' + name);
          }
          if (explicit && node.explicit && (isDirectory || !REPORT_EVIDENCE.includes(key))) {
            throw new Error('ZIP 条目路径重复：' + node.name + '、' + name);
          }
          node.explicit ||= explicit;
        } else {
          node = { part, directory: isDirectory, explicit, name, children: isDirectory ? new Map() : null };
          siblings.set(key, node);
        }
        siblings = node.children;
      }
    },
  });
  const named = new Map();
  for (const name of entries.keys()) {
    const base = basename(name);
    if (REQUIRED_EVIDENCE.includes(base) || REPORT_EVIDENCE.includes(base) || base === 'verify.mjs') {
      named.set(base, name);
    }
  }
  const folderOf = (name) => name.slice(0, name.lastIndexOf('/') + 1);
  const requiredPaths = REQUIRED_EVIDENCE.map((name) => named.get(name)).filter(Boolean);
  const folder = requiredPaths.length ? folderOf(requiredPaths[0]) : '';
  if (folder.split('/').length > 2 || requiredPaths.some((name) => folderOf(name) !== folder)) {
    throw new Error('证据文件路径须共用根目录或同一个单层包装目录：' + requiredPaths.join('、'));
  }
  const files = new Map();
  for (const name of REQUIRED_EVIDENCE) {
    if (named.has(name)) files.set(name, entries.get(named.get(name)));
  }
  const script = named.get('verify.mjs');
  if (script && (counts.get('verify.mjs') > 1 || folderOf(script) !== folder)) {
    throw new Error('证据文件路径重复或不符合归档布局：verify.mjs');
  }
  const reportFileIssues = [];
  for (const name of REPORT_EVIDENCE) {
    const path = named.get(name);
    if (counts.get(name) > 1) reportFileIssues.push('证据文件重复：' + name);
    else if (path && folderOf(path) !== folder) reportFileIssues.push('证据文件路径不符合归档布局：' + name);
    else if (path) files.set(name, entries.get(path));
  }
  return { files, reportFileIssues, hasManifestEntry: counts.has('claims.json') };
}

export function reproduceArchiveReaderSource() {
  return [
    'const EOCD = ' + EOCD + ', CEN = ' + CEN + ';',
    'const basename = ' + basename + ';',
    'const REQUIRED_EVIDENCE = ' + JSON.stringify(REQUIRED_EVIDENCE) + ';',
    'const REPORT_EVIDENCE = ' + JSON.stringify(REPORT_EVIDENCE) + ';',
    readZip, inflateRaw, readReproduceArchive,
  ].join('\n');
}

async function inflateRaw(raw) {
  if (typeof DecompressionStream === 'undefined') throw new Error('当前环境不支持解压 deflate，请用 ReproLab 导出的原始包');
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** 按完整文件名查找（兼容包被解压/重打包后多一层目录） */
export function findEntry(files, filename) {
  const want = filename.toLowerCase();
  for (const [name, data] of files) {
    if (basename(name) === want) return data;
  }
  return null;
}
