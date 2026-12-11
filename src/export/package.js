// 复现包：原始数据（含哈希）+ 计划 + 结果 + 报告 + 自带校验脚本
// node verify.mjs <复现包.zip> 离线核对原始归档。有结构化结论的包还会独立重跑计划。
import { isSha256, sha256, stableStringify } from '../kernel/hash.js';
import { columnValues, numericValues, parseCsv, toDataset } from '../kernel/csv.js';
import { decodeTextBuffer } from '../kernel/decode.js';
import { advanceExecutionState, canonicalArtifact, DSL_VERSION, executePlan, executionSnapshot, PlanError, validatePlan } from '../kernel/index.js';
import { reproduceArchiveReaderSource } from '../kernel/unzip.js';
import { OPERATORS, operatorReplaySource } from '../kernel/ops.js';
import { applyNumericColumns, forceNumericColumn, validateNumericColumns } from '../kernel/profile.js';
import { renderClaim } from '../planner.js';
import { executionEvidenceDifferences, validatePackageEvidence } from './verify-runner.js';
import {
  PACKAGE_REPORT_RELEASE, REPORT_CLAIMS_VERSION, reportClaimsMarkdown, reportClaimsVerifierSource, reproduceReportFrame, uncoveredReportSteps,
} from './report-claims.js';

export async function buildReproducePackage({
  rawCsv, dataset, plan, run, claims, meta = {}, chartSvg = null, includeReportEvidence = claims.length > 0,
}) {
  const dataHash = await sha256(rawCsv);
  const rendered = claims.map((c) => ({ ...c, text: renderClaim(c, run.steps) }));
  const artifact = canonicalArtifact(plan, run.steps, run.excludedRows);
  const generatedAt = new Date().toISOString();

  const { header, footer } = reproduceReportFrame({
    plan, run, dataset, generatedAt, dataHash, hasClaims: includeReportEvidence,
    hasChart: !!chartSvg, uncovered: uncoveredReportSteps(run.steps, claims),
  });
  const report = [...header,
    ...(includeReportEvidence ? reportClaimsMarkdown(claims) : ['（本次执行没有生成可验证结论。）']),
    ...footer,
  ].join('\n');
  const reportHash = includeReportEvidence ? await sha256(report) : undefined;

  const files = [
    typeof rawCsv === 'string' ? { name: 'data.csv', text: rawCsv } : { name: 'data.csv', bytes: rawCsv },
    { name: 'plan.json', text: JSON.stringify(plan, null, 2) },
    {
      name: 'run.json',
      text: JSON.stringify({
        artifactHash: run.artifactHash,
        excludedRows: run.excludedRows || [],
        droppedRows: run.droppedRows || [],
        filteredRows: run.filteredRows || [],
        steps: run.steps.map(publicStep),
      }, null, 2),
    },
    {
      name: 'meta.json',
      text: JSON.stringify({
        ...meta,
        dataHash,
        artifactHash: run.artifactHash,
        generatedAt,
        reprolab: includeReportEvidence ? PACKAGE_REPORT_RELEASE : '1.1.0',
        planEngine: plan.engine,
        reportClaimsVersion: includeReportEvidence ? REPORT_CLAIMS_VERSION : undefined,
        reportHash,
      }, null, 2),
    },
    { name: 'report.md', text: report },
    ...(includeReportEvidence ? [{ name: 'claims.json', text: JSON.stringify({ version: REPORT_CLAIMS_VERSION, claims: rendered }, null, 2) }] : []),
    ...(chartSvg ? [{ name: 'chart.svg', text: chartSvg }] : []),
    { name: 'verify.mjs', text: verifyScript({ hasClaims: includeReportEvidence }) },
  ];
  return { files, report, dataHash, artifactHash: run.artifactHash, artifact, claims: rendered };
}

function publicStep(s) {
  return { id: s.id, op: s.op, params: s.params, inputHash: s.inputHash, outputHash: s.outputHash, ms: s.ms, output: s.output };
}

/** 生成零依赖校验脚本：只用 node 内置模块，逻辑与 src/kernel/index.js 的指纹口径一致 */
export function verifyScript({ hasClaims = false } = {}) {
  return `// ReproLab 归档与证据校验：node verify.mjs <复现包.zip>
// 未给 ZIP 时仅校验脚本旁边已解包的证据。
// 零依赖，校验原始字节、计划和记录的一致性。${hasClaims ? '独立重跑统计并逐条验证报告结论。' : '独立计算统计产物请在界面导入 ZIP。'}
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const decoder = new TextDecoder('utf-8', { fatal: true });
const readBytes = (name) => {
  if (!archive) return readFileSync(new URL('./' + name, import.meta.url));
  const data = archive.files.get(name);
  if (!data) throw new Error('缺少 ' + name);
  return data;
};
const readText = (f) => decoder.decode(readBytes(f));
const readJson = (f) => JSON.parse(readText(f));

const sha = (s) => createHash('sha256').update(s).digest('hex');
const hashValue = (value) => sha(stableStringify(value));

const WHITELIST = ${JSON.stringify(Object.keys(OPERATORS))};
const results = [];
const check = (name, pass, detail) => results.push({ name, pass, detail });

${isSha256.toString()}
${stableStringify.toString()}
${canonicalArtifact.toString()}
${parseCsv.toString()}
${toDataset.toString()}
${decodeTextBuffer.toString()}
${forceNumericColumn.toString()}
${validateNumericColumns.toString()}
${applyNumericColumns.toString()}
${executionSnapshot.toString()}
${advanceExecutionState.toString()}
${validatePackageEvidence.toString()}
${executionEvidenceDifferences.toString()}
${reproduceArchiveReaderSource()}
${hasClaims ? offlineReportFunctionsSource() : ''}

let archive;
if (process.argv[2] !== undefined) {
  try { archive = await readReproduceArchive(readFileSync(process.argv[2])); }
  catch (err) { console.log('⚠ 无法判定：' + err.message); process.exit(2); }
} else {
  console.log('仅检查已解包的证据；校验归档路径时请传入原始 ZIP。');
}

let data, plan, run, meta;
try {
  data = readBytes('data.csv');
  if (!data.length) throw new Error('data.csv 为空');
  plan = readJson('plan.json');
  meta = readJson('meta.json');
  run = readJson('run.json');
  validatePackageEvidence({ plan, run, meta });
} catch (err) {
  console.log('⚠ 无法判定：' + err.message);
  ${hasClaims ? `const replay = await replayReportData(data, plan);
  const reportResult = readReportVerification({ ...replay, meta, plan, evidenceError: err.message });
  printReportVerification(reportResult);
  if (reportResult.status === 'mismatch') process.exit(1);` : ''}
  process.exit(2);
}
${hasClaims ? '' : `if (archive && (archive.hasManifestEntry || meta.reportHash !== undefined ||
    (meta.reportClaimsVersion !== undefined && meta.reportClaimsVersion !== 0))) {
  console.log('⚠ 无法判定报告结论：请使用该复现包中支持结论核验的 verify.mjs。');
  process.exit(2);
}`}

// 1) 数据未被改动
const dataHash = sha(data);
check('数据 SHA-256 与包内记录一致', dataHash === meta.dataHash.toLowerCase(), dataHash.slice(0, 16) + '…');

// 2) 产物指纹可重算（这一步能抓出“改了 run.json 里的数字”）
const recomputed = hashValue(canonicalArtifact(plan, run.steps, run.excludedRows));
check('产物哈希可重算（计划与统计产物）', recomputed === run.artifactHash.toLowerCase(), recomputed.slice(0, 16) + '…');
check('meta.json 与 run.json 的产物哈希一致', meta.artifactHash.toLowerCase() === run.artifactHash.toLowerCase(), run.artifactHash.slice(0, 12) + '…');

// 3) 计划没有越出白名单
const badOps = plan.steps.filter((s) => !WHITELIST.includes(s.op)).map((s) => s.op);
check('计划只使用白名单算子', badOps.length === 0, badOps.length ? '越界：' + badOps.join(',') : WHITELIST.length + ' 个算子内');
const noConfirm = plan.steps.filter((s) => s.op === 'drop_outliers' && s.params?.confirm !== true);
check('破坏性算子已人工确认', noConfirm.length === 0, noConfirm.length ? '缺少 confirm' : '通过');

// 4) 用 CSV 和前序产物重建步骤输入，对记录的步骤输出重新取哈希。
let evidenceError;
try {
  const sourceDataset = toDataset(decodeTextBuffer(data).text);
  validateNumericColumns(plan.numericColumns, sourceDataset);
  const dataset = applyNumericColumns(sourceDataset, plan.numericColumns);
  const state = { dataset, excludedRows: [], droppedRows: [], filteredRows: [], transforms: [] };
  const steps = plan.steps.map(({ id, op, params }, index) => {
    const output = run.steps[index]?.output;
    const inputHash = hashValue(executionSnapshot(state));
    const outputHash = output ? hashValue(output) : '';
    if (output) advanceExecutionState(state, output);
    return { id, op, params: params || {}, inputHash, outputHash };
  });
  const differences = executionEvidenceDifferences(run, { ...state, steps });
  check('确定性执行证据与计划及记录产物一致', differences.length === 0, differences.join('、') || '通过（耗时不参与）');
} catch (err) {
  evidenceError = err;
}

const failed = results.filter((r) => !r.pass);
for (const r of results) console.log((r.pass ? 'PASS  ' : 'FAIL  ') + r.name + '  [' + r.detail + ']');
if (evidenceError) console.log('⚠ 无法判定执行证据：' + evidenceError.message);
${hasClaims ? offlineReportRunSource() : ''}
console.log('');
console.log('产物总哈希：' + run.artifactHash);
if (failed.length) {
  console.log('');
  console.log('✗ ' + failed.length + ' 项未通过：包内容与记录不一致，请勿直接采信。');
  process.exit(1);
}
${hasClaims ? "if (replayMismatch || reportResult.status === 'mismatch') process.exit(1);" : ''}
if (evidenceError) process.exit(2);
${hasClaims
    ? `if (reportResult.status !== 'ok') process.exit(2);
console.log('✓ 执行证据与结论区内的结构化结论均已独立核验。');`
    : "console.log('✓ 文件与确定性执行证据对账通过。请在 ReproLab 导入 ZIP，独立重算统计产物。');"}
`;
}

function offlineReportFunctionsSource() {
  return `${operatorReplaySource()}
const DSL_VERSION = ${DSL_VERSION};
const sha256 = async (input) => sha(input);
const performanceNow = () => performance.now();
${[columnValues, numericValues, PlanError, validatePlan, executePlan].join('\n')}
${reportClaimsVerifierSource()}

const optionalBytes = (file) => { try { return readBytes(file); } catch { return undefined; } };
const optionalText = (bytes) => { try { return bytes && decoder.decode(bytes); } catch { return ''; } };
function readReportVerification({ meta, ...evidence }) {
  const report = optionalBytes('report.md');
  return verifyReportClaims({
    ...evidence, meta, manifestText: optionalText(optionalBytes('claims.json')) ?? '', reportText: optionalText(report),
    reportHash: report && sha(report),
    reportFileIssues: archive?.reportFileIssues,
  });
}
async function replayReportData(data, plan) {
  if (!data || !plan) return {};
  try {
    const dataset = toDataset(decodeTextBuffer(data).text);
    return { dataset, fresh: await executePlan(plan, dataset), dataHash: sha(data) };
  } catch (error) {
    return { replayError: '独立重算失败：' + error.message };
  }
}
function printReportVerification(result) {
  const labels = { ok: '通过', mismatch: '不符', unreproducible: '无法判定' };
  if (result.reason) console.log('报告结论：' + result.reason);
  console.log('核验范围：结论区内的结构化结论。');
  for (const { id, op } of result.uncovered) console.log('未逐条核验：' + id + ' (' + op + ')');
  for (const claim of result.results) {
    console.log(labels[claim.verdict] + '  [' + claim.id + '] ' + claim.text + ' · ' + claim.reason);
    for (const ref of claim.refs) {
      console.log('  第 ' + ref.stepNumber + ' 步 ' + ref.stepId + ' (' + ref.op + ') · ' + ref.field +
        ' · 声明 ' + ref.declared + ' · 重算 ' + ref.actual + ' · run.json 输出字段 ' + ref.outputPath +
        ' · 输入 ' + ref.inputHash + ' · 输出 ' + ref.outputHash);
    }
  }
}`;
}

function offlineReportRunSource() {
  return `// 独立执行使用包内 CSV 与计划，不读取已记录的统计值作为输入。
const replay = await replayReportData(data, plan);
let replayMismatch = false;
if (replay.fresh) {
  const { fresh } = replay;
  const differences = executionEvidenceDifferences(run, fresh);
  replayMismatch = fresh.artifactHash !== run.artifactHash.toLowerCase() || differences.length > 0;
  if (replayMismatch) console.log('FAIL  独立重算执行证据  [' + (differences.join('、') || '产物哈希不一致') + ']');
}
const reportResult = readReportVerification({ ...replay, meta, plan, record: run, dataHash });
printReportVerification(reportResult);`;
}
