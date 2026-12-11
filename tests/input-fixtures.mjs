import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, 'sample-data', 'input-manifest.json'), 'utf8'));
const official = JSON.parse(readFileSync(join(root, 'sample-data', 'official-inputs.json'), 'utf8')).inputs;

export function verifyInputBytes(bytes, expected, name) {
  const actual = createHash('sha256').update(bytes).digest('hex').toUpperCase();
  if (actual !== expected) throw new Error('BLOCKED: ' + name + ' SHA-256 不匹配（expected ' + expected + ', got ' + actual + '）');
  return bytes;
}

export function licensedInput(name) {
  if (!Object.hasOwn(manifest, name)) throw new Error('BLOCKED: 未登记的授权夹具 ' + name);
  return verifyInputBytes(readFileSync(join(root, name)), manifest[name].sha256, name);
}

export function officialInput(name, directory = process.env.REPROLAB_OFFICIAL_DATA_DIR) {
  if (!Object.hasOwn(official, name)) throw new Error('BLOCKED: 未登记的官方输入 ' + name);
  if (!directory) throw new Error('BLOCKED: 请依据 docs/官方数据取数与重建.md 设置 REPROLAB_OFFICIAL_DATA_DIR');
  let actualPath;
  try {
    actualPath = realpathSync(resolve(directory, official[name].filename));
  } catch (error) {
    throw new Error('BLOCKED: 未取得已校验的国家统计局输入 ' + official[name].filename, { cause: error });
  }
  const pathFromRoot = relative(root, actualPath);
  if (!isAbsolute(pathFromRoot) && pathFromRoot !== '..' && !pathFromRoot.startsWith('..' + sep)) {
    throw new Error('BLOCKED: 国家统计局 CSV 必须保留在仓外');
  }
  return verifyInputBytes(readFileSync(actualPath), official[name].sha256, official[name].filename);
}

