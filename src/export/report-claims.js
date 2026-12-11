// 自有报告的结论格式。Markdown 标记只定位声明，实际值来自独立执行后的结论生成器。
import { buildReportClaims, claimTemplates, fillClaimTemplate, formatNumber, quoteClaimLiteral } from '../planner.js';
import { isSha256, stableStringify } from '../kernel/hash.js';
import { executionEvidenceDifferences } from './verify-runner.js';

export const REPORT_CLAIMS_VERSION = 1;
export const PACKAGE_REPORT_RELEASE = '1.4.0';
const PREVIOUS_STATS_RELEASE = '1.3.0';
const PREVIOUS_REPORT_RELEASE = '1.2.0';
const START = '<!-- reprolab:claims:v1 -->';
const END = '<!-- /reprolab:claims -->';
const SOURCE = ' · 出处：';
export const REPORT_CLAIMS_HEADING = '## 结论（每条都能回溯到计算步骤）';
export const REPORT_STEPS_HEADING = '## 步骤时间轴';
const FIELD_PATHS = {
  count: 'outliers.length', diffText: 'diff', slopeSign: 'slope', absSlope: 'slope', pPhrase: 'p',
  topGroup: 'top.group', topMean: 'top.mean', topN: 'top.n', peakFrom: 'peak.from', peakTo: 'peak.to',
  peakCount: 'peak.count', peakPct: 'peak.count / n', ratePct: 'rate',
};
const CHART_ENTRY = '| `chart.svg` | 本次分析的图表（矢量，可直接放进报告） |';

export function reportClaimsMarkdown(claims) {
  return [START, ...claims.map((claim) => reportClaimLine(claim)), END];
}

function markdownText(value, legacy = false) {
  const unsafe = legacy ? /[&<>\\`*_[\]|\r\n]/g : /[&<>\\`*_[\]|\r\n·\u2028\u2029]/g;
  return String(value).replace(unsafe, (char) => `&#${char.charCodeAt(0)};`);
}

function plainText(value) {
  return value.replace(/&#(10|13|38|42|60|62|91|92|93|95|96|124|183|8232|8233);/g, (_, code) => String.fromCharCode(Number(code)));
}

function reportClaimLine(claim, legacy = false) {
  const literal = (value) => markdownText(value, legacy);
  const text = fillClaimTemplate(claim.text, (field) => {
    const ref = claim.refs.find((entry) => entry.field === field);
    const value = literal(formatNumber(ref.value, field));
    return `<!--reprolab:field=${field}-->${value}<!--/reprolab:field-->`;
  }, literal);
  const sources = claim.refs.map((ref) => literal(`${ref.stepId}.${ref.field}`)).join('、');
  return `- **[${claim.id}]** ${text}${SOURCE}${sources}　判定：${literal(claim.verdict)}`;
}

export function uncoveredReportSteps(steps, claims) {
  const covered = new Set(claims.flatMap(({ refs }) => refs.map(({ stepId }) => stepId)));
  return steps.filter(({ id }) => !covered.has(id)).map(({ id, op }) => ({ id, op }));
}

/** 生成并重建报告的固定说明区，未知的额外文字没有结构化核验范围。 */
export function reproduceReportFrame({ plan, run, dataset, generatedAt, dataHash, hasClaims, hasChart, uncovered = [], legacy = false }) {
  const literal = legacy ? String : markdownText;
  const time = typeof generatedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(generatedAt)
    ? generatedAt : '—';
  const rowNote = (() => {
    if (!run.excludedRows?.length) return '> 本计划没有排除任何原始数据行。';
    const parts = [];
    if (run.droppedRows?.length) parts.push(`剔除异常点 ${run.droppedRows.length} 行`);
    if (run.filteredRows?.length) parts.push(`条件筛选 ${run.filteredRows.length} 行`);
    const detail = parts.length ? `（${parts.join('，')}）` : '';
    const list = run.excludedRows.slice(0, 40).join(', ');
    return `> 本计划排除了 ${run.excludedRows.length} 行原始数据${detail}：${list}${run.excludedRows.length > 40 ? ' …' : ''}。可在这里核对。`;
  })();
  const header = [
    '# 分析报告（可溯源）', '',
    `- 问题：${literal(plan.question || '（未填写）')}`,
    `- 生成时间：${time}`,
    `- 原始数据 SHA-256：\`${dataHash}\``,
    `- 数据规模：${dataset.rowCount} 行 × ${dataset.columns.length} 列（${dataset.columns.map((c) => literal(c.name)).join(', ')}）`,
    `- 计划编译方式：${plan.engine === 'llm' ? 'LLM（已通过白名单校验）' : '规则编译（离线、确定性）'}`,
    `- 产物总哈希：\`${run.artifactHash}\``,
    '', REPORT_CLAIMS_HEADING, '',
  ];
  const footer = [
    '', REPORT_STEPS_HEADING, '',
    '| # | 算子 | 参数 | 输入哈希 | 输出哈希 | 耗时(ms) |',
    '| --: | :-- | :-- | :-- | :-- | --: |',
    ...run.steps.map((s, i) => {
      const params = stableStringify(s.params);
      const elapsed = Number.isFinite(s.ms) ? s.ms : '—';
      return `| ${i + 1} | ${literal(s.label)} | ${legacy ? '\`' + params + '\`' : literal(params)} | \`${s.inputHash.slice(0, 12)}\` | \`${s.outputHash.slice(0, 12)}\` | ${elapsed} |`;
    }),
    '', rowNote, '',
    ...(!legacy && uncovered.length ? [
      '## 未逐条核验的步骤', '',
      '以下步骤只核对执行证据，未生成结构化结论。',
      ...uncovered.map(({ id, op }) => `- ${literal(id)}（${literal(op)}）`),
      '',
    ] : []),
    '## 如何校验与独立复现', '',
    '**A. 离线自校验（不需要装任何东西，只要有 Node.js）**', '',
    '\`\`\`bash', 'node verify.mjs', '# 期望输出：全部 PASS，退出码 0', '\`\`\`', '',
    '\`verify.mjs\` 检查 CSV 原始字节、产物指纹、计划步骤及参数、步骤输入与输出哈希、行号清单、算子白名单和人工确认标记。耗时不参与对账。',
    ...(hasClaims ? ['它还会独立执行计划，逐条对照报告原文、声明值与计算步骤。'] : []),
    ...(!legacy ? ['逐条验证限于结论区内具有结构化证据的编号。区外说明和手工附加文字不属于逐条核验结果。'] : []),
    '', '**B. 在界面里重跑（看交互与可视化）**', '',
    '1. 打开 ReproLab；',
    '2. 在「01 数据接入」拖入完整 ZIP，使用统计内核重新执行计划并核对产物、确定性证据和结构化结论。',
    '', '## 文件清单', '', '| 文件 | 说明 |', '| :-- | :-- |',
    '| \`data.csv\` | 原始数据（只读拷贝，哈希记录在 \`meta.json\`） |',
    '| \`plan.json\` | 分析计划 DSL（白名单算子 + 参数） |',
    '| \`run.json\` | 执行记录：每步输入/输出哈希、耗时、完整输出、产物总哈希 |',
    '| \`meta.json\` | 数据哈希、产物哈希、生成时间、编译器 |',
    ...(hasClaims ? ['| \`claims.json\` | 结论编号、原文、步骤、字段及声明值 |'] : []),
    '| \`report.md\` | 本报告 |', '| \`verify.mjs\` | 零依赖自校验脚本 |',
    ...(hasChart ? [CHART_ENTRY] : []), '',
  ];
  return { header, footer };
}

function parseUniqueJson(text) {
  const parsed = JSON.parse(text);
  const stack = [];
  let stringToken;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:]/g)) {
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (token === ':') {
      const key = JSON.parse(stringToken);
      const members = stack.at(-1);
      if (members.has(key)) throw new Error(`claims.json 含重复 JSON 键：${JSON.stringify(key)}`);
      members.add(key);
    } else stringToken = token;
  }
  return parsed;
}

function readManifest(text) {
  if (!text) throw new Error('claims.json 缺失、为空或无法解码');
  const manifest = parseUniqueJson(text);
  if (manifest?.version !== REPORT_CLAIMS_VERSION || !Array.isArray(manifest.claims)) {
    throw new Error('claims.json 版本或结论列表无效');
  }
  const records = new Map();
  const issues = new Map();
  let error;
  for (const item of manifest.claims) {
    if (typeof item?.id !== 'string' || !/^c\d+$/.test(item.id)) {
      error = 'claims.json 的结论编号缺失或无效';
      continue;
    }
    if (records.has(item.id) || issues.has(item.id)) {
      records.delete(item.id);
      issues.set(item.id, `claims.json 的结论编号重复：${item.id}`);
      continue;
    }
    records.set(item.id, item);
  }
  return { entries: records, issues, error };
}

function readReportLines(report) {
  if (!report) throw new Error('report.md 缺失、为空或无法解码');
  const lines = normalizedLines(report.split(/\r?\n/));
  const start = lines.indexOf(START);
  const end = lines.indexOf(END);
  if (start < 1 || end <= start || lines.lastIndexOf(START) !== start || lines.lastIndexOf(END) !== end) {
    throw new Error('report.md 的结构化结论区缺失或重复');
  }
  const rows = new Map();
  const issues = new Map();
  let error;
  for (const line of lines.slice(start + 1, end)) {
    const match = /^- \*\*\[(c\d+)\]\*\* ([^\r\n]*)$/.exec(line);
    if (!match) {
      error = 'report.md 中有无法定位的结论行';
      continue;
    }
    const [, id, content] = match;
    if (rows.has(id) || issues.has(id)) {
      rows.delete(id);
      issues.set(id, `report.md 的结论编号重复：${id}`);
      continue;
    }
    const bodyEnd = content.lastIndexOf(SOURCE);
    if (bodyEnd < 0) {
      issues.set(id, 'report.md 的结论行缺少出处');
      continue;
    }
    const markers = new Map();
    const body = content.slice(0, bodyEnd);
    const displayed = body.replace(/<!--reprolab:field=([\w.]+)-->([^<>]*)<!--\/reprolab:field-->/g, (_, field, value) => {
      if (markers.has(field)) issues.set(id, 'report.md 的结论字段标记重复');
      markers.set(field, value);
      return value;
    });
    rows.set(id, { line, text: plainText(displayed), markers });
  }
  return { entries: rows, issues, error, header: lines.slice(0, start), footer: lines.slice(end + 1) };
}

function normalizedLines(lines) {
  return lines.map((line) => line.trimEnd()).filter((line) => line.trim());
}

function attemptRead(reader, input) {
  try { return reader(input); }
  catch (error) { return { entries: new Map(), issues: new Map(), error: error.message }; }
}

function reportFrameForReplay({ meta, plan, record, fresh, dataset, hasClaims, hasChart, uncovered, legacy }) {
  const run = { ...record, steps: record.steps.map((step, i) => ({ ...step, label: fresh.steps[i]?.label })) };
  return reproduceReportFrame({
    dataset, plan, run, dataHash: meta?.dataHash?.toLowerCase(), generatedAt: meta?.generatedAt,
    hasClaims, hasChart, uncovered, legacy,
  });
}

export function hasReportEvidence(meta, manifestText, reportText) {
  return [PACKAGE_REPORT_RELEASE, PREVIOUS_STATS_RELEASE, PREVIOUS_REPORT_RELEASE].includes(meta?.reprolab) ||
    (meta?.reportClaimsVersion !== undefined && meta.reportClaimsVersion !== 0) ||
    meta?.reportHash !== undefined || manifestText !== undefined || !!reportText?.includes(START);
}

export function verifyReportClaims({
  meta, manifestText, reportText, reportHash, plan, record, fresh, dataset, dataHash, replayError, evidenceError, reportFileIssues = [],
}) {
  if (!hasReportEvidence(meta, manifestText, reportText)) return null;
  const version = meta?.reportClaimsVersion;
  const legacy = meta?.reprolab === PREVIOUS_REPORT_RELEASE;
  const referenceClaims = fresh ? buildReportClaims(fresh.steps, {
    legacy, markUnavailableStats: meta?.reprolab !== PREVIOUS_STATS_RELEASE,
  }) : [];
  // 首版允许真正没有结论的分析。仍要求原空报告存留，并由重算确认其没有可生成的结论。
  if (legacy && version === 0 && manifestText === undefined && !meta.reportHash && fresh && record && dataset && reportText &&
      !referenceClaims.length && !reportFileIssues.length && !evidenceError) {
    const lines = normalizedLines(reportText.split(/\r?\n/));
    const frame = reportFrameForReplay({ meta, plan, record, fresh, dataset, hasClaims: false, hasChart: lines.includes(CHART_ENTRY), legacy });
    const expected = normalizedLines([...frame.header, '（本次执行没有生成可验证结论。）', ...frame.footer]);
    if (expected.join('\n') === lines.join('\n')) return null;
  }
  const manifest = attemptRead(readManifest, manifestText);
  const report = attemptRead(readReportLines, reportText);
  const expected = new Map(referenceClaims.map((claim) => [claim.id, claim]));
  const ids = new Set([...expected.keys(), ...manifest.entries.keys(), ...report.entries.keys(), ...manifest.issues.keys(), ...report.issues.keys()]);
  const uncovered = fresh ? uncoveredReportSteps(fresh.steps, referenceClaims) : [];
  const versionError = version === REPORT_CLAIMS_VERSION ? '' : 'meta.json 缺少受支持的报告结论版本';
  const needsReportHash = isSha256(reportHash) && !isSha256(meta?.reportHash);
  const reportChanged = isSha256(reportHash) && isSha256(meta?.reportHash) && reportHash !== meta.reportHash.toLowerCase();
  const headerOrFooterChanged = fresh && record && dataset && report.header && !evidenceError && (() => {
    const frame = reportFrameForReplay({
      meta, plan, record, fresh, dataset,
      hasClaims: true, hasChart: report.footer.includes(CHART_ENTRY), uncovered, legacy,
    });
    return normalizedLines(frame.header).join('\n') !== report.header.join('\n') ||
      normalizedLines(frame.footer).join('\n') !== report.footer.join('\n');
  })();
  const issues = [replayError, evidenceError, versionError, manifest.error, report.error, ...reportFileIssues,
    needsReportHash && 'meta.json 缺少有效的报告 SHA-256',
    headerOrFooterChanged && '报告结论区外存在额外或变更的内容，未核验'].filter(Boolean);
  const canMatchRecord = !!(fresh && record && !evidenceError);
  const differences = canMatchRecord ? executionEvidenceDifferences(record, fresh) : [];
  const dataChanged = isSha256(meta?.dataHash) && dataHash !== meta.dataHash.toLowerCase();
  const stepPositions = new Map(fresh?.steps.map((step, index) => [step.id, index]));

  const results = [...ids].map((id) => {
    const claim = manifest.entries.get(id);
    const row = report.entries.get(id);
    const reference = expected.get(id);
    const text = row?.text ?? (typeof claim?.text === 'string' ? claim.text : '');
    const unknown = (reason) => ({ id, text, refs: [], verdict: 'unreproducible', reason });
    const claimIssue = manifest.issues.get(id);
    const rowIssue = report.issues.get(id);
    if (!reference) return unknown(replayError || evidenceError || '独立重算未生成可定位到该编号的结论');
    const calculatedLine = reportClaimLine(reference, legacy);
    const sourceStart = calculatedLine.lastIndexOf(SOURCE);
    const calculatedBody = calculatedLine.slice(`- **[${id}]** `.length, sourceStart);
    const calculatedText = plainText(calculatedBody.replace(/<!--(?:reprolab:field=[\w.]+|\/reprolab:field)-->/g, ''));
    // 当一方证据不可用时，另一方的绑定仍可单独验证。仅接受与可信模板出处一致的独立正文证据。
    const independentlyBound = row && !rowIssue && row.line.slice(row.line.lastIndexOf(SOURCE)) === calculatedLine.slice(sourceStart);
    const refs = [];
    const declarations = Array.isArray(claim?.refs) ? claim.refs : [];
    let incomplete = [claimIssue, rowIssue, !claim && manifest.error, !row && report.error].filter(Boolean).join('；');
    if (!incomplete && (!claim || !row || declarations.length !== reference.refs.length || row.markers.size !== reference.refs.length ||
        typeof claim.text !== 'string' || !claim.text || typeof claim.verdict !== 'string')) {
      incomplete = '结论缺少可比较的字段或原文';
    }
    for (const ref of reference.refs) {
      const declaredRef = declarations.find((item) => item?.stepId === ref.stepId && item.field === ref.field);
      const valid = (value) => Number.isFinite(value) || typeof value === 'string' || typeof value === 'boolean';
      const hasDeclared = !claimIssue && valid(declaredRef?.value);
      const hasDisplay = !rowIssue && row?.markers.has(ref.field) && (hasDeclared || independentlyBound);
      if (!hasDeclared || !hasDisplay || !valid(ref.value)) incomplete ||= `来源或数值无法确认：${ref.stepId}.${ref.field}`;
      if ((!hasDisplay && !hasDeclared) || !valid(ref.value)) continue;
      const index = stepPositions.get(ref.stepId);
      const step = fresh.steps[index];
      const display = hasDisplay ? row.markers.get(ref.field) : undefined;
      const displayMatches = !hasDisplay || display === markdownText(formatNumber(ref.value, ref.field), legacy);
      const stepChanged = canMatchRecord && (differences.some((item) => item.startsWith(`第 ${index + 1} 步 `)) ||
        stableStringify(record.steps[index]?.output) !== stableStringify(step.output));
      refs.push({
        stepId: ref.stepId, field: ref.field, op: step.op, label: step.label, stepNumber: index + 1,
        outputPath: FIELD_PATHS[ref.field] || ref.field,
        declared: displayMatches && hasDeclared ? declaredRef.value : plainText(display),
        actual: ref.value, inputHash: step.inputHash, outputHash: step.outputHash,
        valueMatches: (!hasDeclared || declaredRef.value === ref.value) && displayMatches,
        stepChanged,
      });
    }
    const reason = refs.some((ref) => !ref.valueMatches) ? '声明值与独立重算值不一致'
      : refs.some((ref) => ref.stepChanged) ? '引用步骤的执行证据与独立重算不符'
      : dataChanged ? '原始数据 SHA-256 与包内记录不一致'
      : !incomplete && (row.line !== calculatedLine || claim.text !== calculatedText || claim.verdict !== reference.verdict) ? '报告原文、判定用语或出处与独立重算不一致'
      : '';
    incomplete ||= evidenceError;
    return { id, text, refs, verdict: reason ? 'mismatch' : incomplete ? 'unreproducible' : 'ok',
      reason: [reason, incomplete].filter(Boolean).join('；') || '声明与独立重算一致' };
  });

  const status = reportChanged || results.some((result) => result.verdict === 'mismatch') ? 'mismatch'
    : issues.length || !results.length || results.some((result) => result.verdict === 'unreproducible') ? 'unreproducible' : 'ok';
  const reason = [reportChanged && 'report.md 的文件 SHA-256 与导出记录不一致', ...issues,
    !results.length && '没有可逐条核验的结论'].filter(Boolean).join('；');
  return { status, results, dataHash, reason, uncovered };
}

/** 复用同一套报告解析与逐条判定，生成的离线脚本无需读取本仓库。 */
export function reportClaimsVerifierSource() {
  return `const REPORT_CLAIMS_VERSION = ${REPORT_CLAIMS_VERSION};
const PACKAGE_REPORT_RELEASE = ${JSON.stringify(PACKAGE_REPORT_RELEASE)};
const PREVIOUS_STATS_RELEASE = ${JSON.stringify(PREVIOUS_STATS_RELEASE)};
const PREVIOUS_REPORT_RELEASE = ${JSON.stringify(PREVIOUS_REPORT_RELEASE)};
const START = ${JSON.stringify(START)};
const END = ${JSON.stringify(END)};
const SOURCE = ${JSON.stringify(SOURCE)};
const CHART_ENTRY = ${JSON.stringify(CHART_ENTRY)};
const REPORT_CLAIMS_HEADING = ${JSON.stringify(REPORT_CLAIMS_HEADING)};
const REPORT_STEPS_HEADING = ${JSON.stringify(REPORT_STEPS_HEADING)};
const FIELD_PATHS = ${JSON.stringify(FIELD_PATHS)};
${[markdownText, plainText, reportClaimLine, reproduceReportFrame, uncoveredReportSteps, parseUniqueJson, readManifest,
    readReportLines, normalizedLines, attemptRead, reportFrameForReplay, claimTemplates, buildReportClaims,
    quoteClaimLiteral, fillClaimTemplate, formatNumber, hasReportEvidence, verifyReportClaims].join('\n')}`;
}
