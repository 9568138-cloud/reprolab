// 复现包的五项基础对账。ZIP 导入另用统计内核独立重算，离线脚本另按已记录产物重建执行证据。
import { isSha256, sha256, stableStringify } from '../kernel/hash.js';
import { canonicalArtifact } from '../kernel/index.js';
import { OPERATORS } from '../kernel/ops.js';
import { validateNumericColumns } from '../kernel/profile.js';

export async function verifyPackage({ rawCsv, plan, run, meta }) {
  validatePackageEvidence({ plan, run, meta });
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });

  const dataHash = await sha256(rawCsv);
  add('数据 SHA-256 与包内记录一致', dataHash === meta.dataHash.toLowerCase(), `${dataHash.slice(0, 16)}…`);

  const recomputed = await sha256(stableStringify(canonicalArtifact(plan, run.steps, run.excludedRows)));
  add('产物哈希可重算（计划与统计产物）', recomputed === run.artifactHash.toLowerCase(), `${recomputed.slice(0, 16)}…`);

  add('meta 与 run 的产物哈希一致', meta.artifactHash.toLowerCase() === run.artifactHash.toLowerCase(), `${run.artifactHash.slice(0, 12)}…`);

  const whitelist = Object.keys(OPERATORS);
  const badOps = plan.steps.map((s) => s.op).filter((op) => !whitelist.includes(op));
  add('计划只使用白名单算子', badOps.length === 0, badOps.length ? `越界：${badOps.join(',')}` : `${whitelist.length} 个算子内`);

  const noConfirm = plan.steps.filter((s) => s.op === 'drop_outliers' && s.params?.confirm !== true);
  add('破坏性算子已人工确认', noConfirm.length === 0, noConfirm.length ? '缺少 confirm' : '通过');

  return { checks, passed: checks.every((c) => c.pass), dataHash };
}

/** 在独立重算前确认记录包含可比较的确定性证据。 */
export function validatePackageEvidence({ plan, run, meta }) {
  const invalidIdentity = (step) => ['id', 'op'].filter((key) => typeof step?.[key] !== 'string' || !step[key].trim());
  if (!Number.isInteger(plan?.version) || !Array.isArray(plan.steps) || !plan.steps.length || plan.steps.some((step) => invalidIdentity(step).length)) {
    throw new Error('plan.json 缺少有效的版本、计划步骤或步骤 id / op');
  }
  validateNumericColumns(plan.numericColumns);
  if (!Array.isArray(run?.steps) || !run.steps.length) throw new Error('run.json 缺少执行步骤');
  for (const [file, key, value] of [
    ['run.json', 'artifactHash', run.artifactHash],
    ['meta.json', 'dataHash', meta?.dataHash],
    ['meta.json', 'artifactHash', meta?.artifactHash],
  ]) {
    if (!isSha256(value)) throw new Error(`${file} 的 ${key} 缺失或不是 64 位十六进制 SHA-256`);
  }
  for (const field of ['excludedRows', 'droppedRows', 'filteredRows']) {
    const rows = run[field];
    if (!Array.isArray(rows) || !rows.every((row) => Number.isSafeInteger(row) && row >= 2)) {
      throw new Error(`run.json 缺少有效的 ${field}（CSV 行号数组）`);
    }
  }
  for (const [index, step] of run.steps.entries()) {
    const invalid = invalidIdentity(step);
    if (!step?.output || typeof step.output !== 'object' || Array.isArray(step.output)) invalid.push('output');
    if (!step?.params || typeof step.params !== 'object' || Array.isArray(step.params)) invalid.push('params');
    for (const key of ['inputHash', 'outputHash']) {
      if (!isSha256(step?.[key])) invalid.push(key);
    }
    if (invalid.length) throw new Error(`run.json 第 ${index + 1} 步缺少有效字段：${invalid.join('、')}`);
  }
}

/** 比对确定性证据。步骤统计产物已由产物指纹检查，耗时随执行变化。 */
export function executionEvidenceDifferences(record, reference) {
  const differences = [];
  for (const field of ['excludedRows', 'droppedRows', 'filteredRows']) {
    if (stableStringify(record[field]) !== stableStringify(reference[field])) differences.push(field);
  }
  if (record.steps.length !== reference.steps.length) differences.push('执行步骤数量');
  for (const [index, actual] of reference.steps.entries()) {
    const expected = record.steps[index];
    if (!expected) continue;
    for (const field of ['id', 'op', 'params']) {
      if (stableStringify(expected[field]) !== stableStringify(actual[field])) differences.push(`第 ${index + 1} 步 ${field}`);
    }
    for (const field of ['inputHash', 'outputHash']) {
      if (expected[field].toLowerCase() !== actual[field]) differences.push(`第 ${index + 1} 步 ${field}`);
    }
  }
  return differences;
}
