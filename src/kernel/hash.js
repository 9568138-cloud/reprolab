// 稳定序列化 + SHA-256：同一数据/同一计划必须得到逐位一致的哈希
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

const enc = new TextEncoder();

/** @param {string|Uint8Array} input 文本用 UTF-8 编码，文件字节直接校验 */
export async function sha256(input) {
  const bytes = typeof input === 'string' ? enc.encode(input) : input;
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(bytes).digest('hex');
}

export function isSha256(value) {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/i.test(value);
}

export function shortHash(h, n = 8) {
  return (h || '').slice(0, n);
}
