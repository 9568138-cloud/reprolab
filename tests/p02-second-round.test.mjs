import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { auditReport, resolveStepField } from '../src/audit.js';
import { buildReproducePackage } from '../src/export/package.js';
import { reportClaimsMarkdown, reproduceReportFrame } from '../src/export/report-claims.js';
import { zipStore } from '../src/export/zip.js';
import { toDataset } from '../src/kernel/csv.js';
import { executePlan } from '../src/kernel/index.js';
import { readReproduceArchive } from '../src/kernel/unzip.js';
import { buildClaims, renderClaim } from '../src/planner.js';

const plan = { version: 1, steps: [{ id: 'stats', op: 'describe', params: { column: 'y' } }] };
const regular = 'id,y\na,8\nb,10\n';
const overflow = 'id,y\na,1e308\nb,1e308\n';

async function describe(rawCsv) {
  const dataset = toDataset(rawCsv);
  const run = await executePlan(plan, dataset);
  const claims = buildClaims(plan, run.steps);
  return { rawCsv, dataset, plan, run, claims };
}

test('P2-1 描述统计逐字段生成可核验结论', async (t) => {
  for (const { label, csv, n, mean, missing } of [
    { label: '普通数据', csv: regular, n: 2, mean: 9 },
    { label: '两个极大正数', csv: overflow, n: 2, mean: null, missing: /无法判定.*均值.*中位数/ },
    { label: '极大正负数', csv: 'id,y\na,1e308\nb,-1e308\n', n: 2, mean: 0, missing: /均值 0.*无法判定.*标准差.*方差/ },
    { label: '含空值', csv: regular + 'c,\n', n: 2, mean: 9 },
    { label: '全空列', csv: 'id,y\na,\nb,\n', n: 0, mean: undefined, missing: /无法判定.*均值.*中位数.*最小值.*最大值/ },
    { label: '单个有效值', csv: 'id,y\na,8\nb,\n', n: 1, mean: 8 },
  ]) {
    await t.test(label, async () => {
      const args = await describe(csv);
      const [claim] = args.claims;
      const { stats } = args.run.steps[0].output;
      assert.equal(stats.n, n);
      assert.equal(stats.mean, mean);
      const text = renderClaim(claim, args.run.steps);
      assert.equal(claim.refs.find(({ field }) => field === 'stats.n').value, n);
      assert.deepEqual(claim.refs.map(({ field }) => field), ['n', 'mean', 'median', 'min', 'max']
        .filter((field) => Number.isFinite(stats[field])).map((field) => 'stats.' + field));
      if (missing) assert.match(text, missing);
      else assert.match(text, new RegExp('均值 ' + mean));
      const pkg = await buildReproducePackage(args);
      const saved = JSON.parse(pkg.files.find(({ name }) => name === 'run.json').text);
      assert.equal(saved.artifactHash, args.run.artifactHash);
      assert.deepEqual(saved.steps[0].output.stats, stats);
    });
  }
});

test('P2-2 审计重算描述统计五字段、识别篡改和不可用结果', async () => {
  const normal = await describe(regular);
  const claims = normal.claims[0].refs.map((ref) => ({ ...ref, text: ref.field }));
  const input = { ...normal, claims, expectedArtifactHash: normal.run.artifactHash };
  const checked = await auditReport(input);
  assert.deepEqual(checked.results.map(({ actual }) => actual), [2, 9, 9, 8, 10]);
  assert.equal(checked.summary.passed, true);
  assert.equal(checked.summary.hashMatches, true);
  const changed = await auditReport({ ...input, claims: claims.map((item) =>
    item.field === 'stats.mean' ? { ...item, value: 12 } : item) });
  assert.equal(changed.summary.mismatch, 1);
  const extreme = await describe(overflow);
  const step = extreme.run.steps[0];
  assert.equal(resolveStepField(step, 'stats.mean'), null);
  assert.equal(resolveStepField(step, 'stats.unknown'), undefined);
  const unavailable = await auditReport({ ...extreme, claims: [{ stepId: 'stats', field: 'stats.mean', value: 0 }] });
  assert.equal(unavailable.results[0].verdict, 'unreproducible');
  assert.equal(unavailable.results[0].actual, null);
});

const move = (entries, name, to) => entries.map((entry) => entry.name === name ? { ...entry, name: to } : entry);

function verifyRawArchive(entries, archive) {
  const dir = mkdtempSync(join(tmpdir(), 'reprolab-third-round-'));
  const written = [];
  try {
    for (const [name, contents] of [
      ['verify.mjs', entries.find((entry) => entry.name.endsWith('verify.mjs')).text],
      ['fixture.zip', archive],
    ]) {
      const path = join(dir, name);
      writeFileSync(path, contents, { flag: 'wx' });
      written.push(path);
    }
    return spawnSync(process.execPath, written, { encoding: 'utf8', timeout: 10000 });
  } finally {
    for (const path of written) unlinkSync(path);
    rmdirSync(dir);
  }
}

function verifyArchiveFromStdin(entries, archive) {
  const dir = mkdtempSync(join(tmpdir(), 'reprolab-nfc-'));
  const script = join(dir, 'verify.mjs');
  try {
    const verifier = entries.find((entry) => entry.name.endsWith('verify.mjs')).text;
    writeFileSync(script, verifier, { flag: 'wx' });
    // 只把归档参数绑定到 stdin，使原样脚本读取内存中的 ZIP 字节。
    return spawnSync(process.execPath, ['--import', 'data:text/javascript,process.argv%5B2%5D%3D0', script, '-'],
      { input: archive, encoding: 'utf8', timeout: 10000 });
  } finally {
    try { unlinkSync(script); }
    finally { rmdirSync(dir); }
  }
}

test('P2-3 页面处理器和独立脚本核对同一 ZIP 的证据路径', async (t) => {
  const { files } = await buildReproducePackage(await describe(regular));
  const els = new Map();
  const el = (id) => {
    if (!els.has(id)) els.set(id, {
      innerHTML: '', textContent: '', value: '', events: new Map(),
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(event, handler) { this.events.set(event, handler); },
      querySelector() { return null; }, querySelectorAll() { return []; }, scrollIntoView() {},
    });
    return els.get(id);
  };
  globalThis.document = { getElementById: el, querySelector() { return null; } };
  t.after(() => { delete globalThis.document; });
  await import('../src/ui/app.js');

  const dir = mkdtempSync(join(tmpdir(), 'reprolab-second-round-'));
  const written = [];
  t.after(() => {
    for (const filename of written) unlinkSync(filename);
    rmdirSync(dir);
  });
  for (const { name, text, bytes } of files) {
    const path = join(dir, name);
    writeFileSync(path, bytes ?? text, { flag: 'wx' });
    written.push(path);
  }
  const runOffline = (archive) => {
    const path = join(dir, 'fixture.zip');
    if (!written.includes(path)) written.push(path);
    writeFileSync(path, archive);
    return spawnSync(process.execPath, [join(dir, 'verify.mjs'), path], { encoding: 'utf8', timeout: 10000 });
  };
  const drop = async (archive) => {
    const file = new File([archive], 'second-round.zip', { type: 'application/zip' });
    await el('dropzone').events.get('drop')({ preventDefault() {}, dataTransfer: { files: [file] } });
    return el('reproResult').innerHTML;
  };
  const claim = files.find(({ name }) => name === 'claims.json');
  for (const [label, entries, code, detail] of [
    ['根目录', files, 0, /stats.mean/],
    ['单层包装', files.map((entry) => ({ ...entry, name: 'bundle/' + entry.name })), 0, /stats.mean/],
    ['唯一大小写变体', move(files, 'claims.json', 'CLAIMS.JSON'), 0, /stats.mean/],
    ['claims.json 单独嵌套', move(files, 'claims.json', 'bundle/claims.json'), 2, /路径.*claims.json/],
    ['report.md 单独嵌套', move(files, 'report.md', 'bundle/report.md'), 2, /路径.*report.md/],
    ['证据在不同目录', move(files, 'run.json', 'bundle/run.json'), 2, /路径.*run.json/],
    ['同名跨目录重复', [...files, { ...claim, name: 'bundle/claims.json' }], 2, /重复.*claims.json/],
    ['大小写重复', [...files, { ...claim, name: 'CLAIMS.JSON' }], 2, /重复.*claims.json/],
    ['完全重复', [...files, claim], 2, /重复.*claims.json/],
    ...['../claims.json', '/claims.json', 'C:/claims.json', '//host/share/claims.json', 'bundle\\sub/claims.json']
      .map((name) => [name, move(files, 'claims.json', name), 2, /路径/]),
  ]) {
    await t.test(label, async () => {
      const archive = zipStore(entries);
      const html = await drop(archive);
      const offline = runOffline(archive);
      assert.ifError(offline.error);
      assert.match(html, code === 0 ? /✅ 通过/ : /⚠️ 无法判定/);
      assert.equal(offline.status, code, offline.stdout + offline.stderr);
      assert.match(html, detail);
      assert.match(offline.stdout, detail);
    });
  }
  await t.test('部分字段不可用仍通过原包回导及离线核验', async () => {
    const { files: partial } = await describe(overflow).then(buildReproducePackage);
    const archive = zipStore(partial);
    const html = await drop(archive);
    const offline = runOffline(archive);
    assert.match(html, /✅ 通过/);
    assert.match(html, /无法判定：均值、中位数/);
    assert.equal(offline.status, 0, offline.stdout + offline.stderr);
    assert.match(offline.stdout, /无法判定：均值、中位数/);
  });
  await t.test('分析页面保留时间轴，正常描述统计生成审计案', async () => {
    const fire = (id, event, data = {}) => el(id).events.get(event)(data);
    const loadPlan = () => fire('planFile', 'change', { target: { files: [new File([JSON.stringify(plan)], 'describe.json')] } });
    el('pasteInput').value = overflow;
    await fire('loadPaste', 'click');
    await loadPlan();
    await fire('runBtn', 'click');
    assert.match(el('timeline').innerHTML, /data-step="stats"/);
    assert.match(el('claims').innerHTML, /无法判定：均值、中位数/);
    el('pasteInput').value = regular;
    await fire('loadPaste', 'click');
    await loadPlan();
    await fire('runBtn', 'click');
    await fire('auditFromRun', 'click');
    const audit = JSON.parse(el('auditJson').value);
    assert.deepEqual(audit.claims.map(({ value }) => value), [2, 9, 9, 8, 10]);
    assert.equal(audit.expectedArtifactHash, (await describe(regular)).run.artifactHash);
  });

  const wrapped = files.map((entry) => ({ ...entry, name: 'Review/' + entry.name }));
  const parentFile = { name: 'Review', text: '普通附件' };
  const parentDirectory = { name: 'Review/', text: '' };
  const mixedFilenames = move(move(wrapped, 'Review/claims.json', 'Review/CLAIMS.JSON'),
    'Review/report.md', 'Review/Report.MD');
  for (const [label, entries, issue, structural = true] of [
    ['合法根目录', files],
    ['带显式目录条目的合法包装', [...wrapped, parentDirectory]],
    ['包装内唯一证据文件名大小写变体', mixedFilenames],
    ['祖先文件先于隐式目录', [parentFile, ...wrapped], /文件与目录路径冲突.*Review/],
    ['祖先文件晚于隐式目录', [...wrapped, parentFile], /文件与目录路径冲突.*Review/],
    ['折叠大小写后的祖先文件冲突', [...wrapped, { ...parentFile, name: 'REVIEW' }], /文件与目录路径冲突.*Review/i],
    ['多个层级的普通附件祖先路径冲突', [...files, { name: 'extra/docs', text: '' },
      { name: 'extra/docs/readme.txt', text: '' }], /文件与目录路径冲突.*extra\/docs/],
    ['显式目录下的祖先文件冲突', [...wrapped, { name: 'Review/notes', text: '' },
      { name: 'Review/notes/archive/', text: '' }], /文件与目录路径冲突.*Review\/notes/],
    ['文件与显式目录同路径', [...wrapped, parentDirectory, parentFile], /文件与目录路径冲突.*Review/],
    ['执行证据的包装目录大小写混用', move(wrapped, 'Review/run.json', 'review/run.json'), /目录路径大小写.*Review.*review/],
    ['报告证据的包装目录大小写混用', move(wrapped, 'Review/report.md', 'review/report.md'), /目录路径大小写.*Review.*review/],
    ['不同包装分担执行证据', move(wrapped, 'Review/run.json', 'Other/run.json'), /路径.*run\.json/],
    ['根目录与包装混用', move(wrapped, 'Review/data.csv', 'data.csv'), /路径.*data\.csv/],
    ['结构化证据完全重复', [...files, claim], /证据文件重复.*claims\.json/, false],
    ['结构化证据大小写重复', [...files, { ...claim, name: 'CLAIMS.JSON' }], /证据文件重复.*claims\.json/, false],
    ['尾点路径歧义', [...files, { ...claim, name: 'claims.json.' }], /条目路径无效.*claims\.json\./],
  ]) {
    await t.test('第三轮归档回归 · ' + label, async () => {
      const archive = zipStore(entries);
      const [html, decoded] = await Promise.all([
        drop(archive),
        readReproduceArchive(archive).then((result) => ({ result }), (error) => ({ error })),
      ]);
      const offline = verifyRawArchive(entries, archive);
      assert.ifError(offline.error);
      assert.equal(offline.stderr, '');
      if (!issue) {
        assert.ok(decoded.result?.files.get('claims.json'), decoded.error?.message);
        assert.match(html, /✅ 通过[\s\S]*stats\.mean/);
        assert.equal(offline.status, 0, offline.stdout);
        assert.match(offline.stdout, /stats\.mean.*声明 9.*重算 9/);
        return;
      }
      assert.match(html, /⚠️ 无法判定/, '页面应拒绝路径歧义');
      assert.doesNotMatch(html, /✅ 通过/);
      assert.equal(offline.status, 2, offline.stdout);
      assert.match(html, issue);
      assert.match(offline.stdout, issue);
      if (structural) {
        assert.match(decoded.error?.message ?? '', issue);
        assert.doesNotMatch(offline.stdout, /^PASS\s/m, '结构冲突应在执行证据对账之前被发现');
      } else {
        assert.match(decoded.result?.reportFileIssues.join('\n') ?? '', issue);
      }
    });
  }

  for (const kind of ['1.2.0 有结论', '1.2.0 空报告', '1.1.0 重复可选报告']) {
    await t.test('第三轮归档回归 · ' + kind, async () => {
      const { rawCsv, dataset } = await describe(regular);
      const hasClaims = kind === '1.2.0 有结论';
      const legacyPlan = hasClaims ? { version: 1, steps: [
        { id: 'groups', op: 'group_summary', params: { groupBy: 'id', column: 'y' } },
      ] } : plan;
      const run = await executePlan(legacyPlan, dataset);
      const claims = hasClaims ? buildClaims(legacyPlan, run.steps) : [];
      const pkg = await buildReproducePackage({ rawCsv, dataset, plan: legacyPlan, run, claims });
      const metaEntry = pkg.files.find((entry) => entry.name === 'meta.json');
      const reportEntry = pkg.files.find((entry) => entry.name === 'report.md');
      const meta = JSON.parse(metaEntry.text);
      if (kind.startsWith('1.2.0')) {
        meta.reprolab = '1.2.0';
        meta.reportClaimsVersion = hasClaims ? 1 : 0;
        const { header, footer } = reproduceReportFrame({
          plan: legacyPlan, run, dataset, generatedAt: meta.generatedAt, dataHash: pkg.dataHash, hasClaims, legacy: true,
        });
        const body = hasClaims ? reportClaimsMarkdown(claims) : ['（本次执行没有生成可验证结论。）'];
        reportEntry.text = [...header, ...body, ...footer].join('\n');
        if (hasClaims) meta.reportHash = createHash('sha256').update(reportEntry.text).digest('hex');
      } else {
        pkg.files.push({ name: 'old-copy/REPORT.MD', text: '旧包可选报告副本' });
      }
      metaEntry.text = JSON.stringify(meta);
      const archive = zipStore(pkg.files);
      assert.ok((await readReproduceArchive(archive)).files.get('run.json'));
      assert.match(await drop(archive), hasClaims ? /✅ 通过[\s\S]*groupCount/ : /✅ 通过.*确定性执行证据一致/);
      const offline = verifyRawArchive(pkg.files, archive);
      assert.ifError(offline.error);
      assert.equal(offline.status, 0, offline.stdout + offline.stderr);
      assert.match(offline.stdout, hasClaims ? /groupCount.*声明 2.*重算 2/ : /确定性执行证据对账通过/);
    });
  }

  const composed = 'Caf\u00e9';
  const decomposed = 'Cafe\u0301';
  const unicodeWrapped = files.map((entry) => ({ ...entry, name: composed + '/' + entry.name }));
  const attachment = (name) => ({ name, text: '普通附件' });
  const unicodeParent = attachment(decomposed);
  const representative = unicodeWrapped[0].name;

  for (const [label, entries, diagnostic, names] of [
    ['祖先文件在前', [unicodeParent, ...unicodeWrapped], /文件与目录路径冲突/, [decomposed, representative]],
    ['祖先文件在后', [...unicodeWrapped, unicodeParent], /文件与目录路径冲突/, [representative, decomposed]],
    ['等价目录下的重复附件', [...files, attachment(composed + '/note.txt'), attachment(decomposed + '/note.txt')],
      /目录路径.*NFC/, [composed + '/note.txt', decomposed + '/note.txt']],
    ['等价的附件文件名', [...files, attachment('notes/' + composed + '.txt'), attachment('notes/' + decomposed + '.txt')],
      /条目路径重复/, ['notes/' + composed + '.txt', 'notes/' + decomposed + '.txt']],
    ['包装目录混用', move(unicodeWrapped, composed + '/run.json', decomposed + '/run.json'),
      /目录路径.*NFC/, [representative, decomposed + '/run.json']],
    ['NFC 与大小写组合', move(unicodeWrapped, composed + '/report.md', 'CAFE\u0301/report.md'),
      /目录路径.*NFC/, [representative, 'CAFE\u0301/report.md']],
    ['多级祖先文件', [...files, attachment('notes/' + composed), attachment('notes/' + decomposed + '/sub/note.txt')],
      /文件与目录路径冲突/, ['notes/' + composed, 'notes/' + decomposed + '/sub/note.txt']],
    ['Unicode 路径尾点仍无效', [...files, attachment(decomposed + './note.txt')],
      /条目路径无效/, [decomposed + './note.txt']],
    ['Unicode 路径尾随空格仍无效', [...files, attachment(decomposed + ' /note.txt')],
      /条目路径无效/, [decomposed + ' /note.txt']],
  ]) {
    await t.test('第四轮 NFC 回归 · ' + label, async () => {
      const archive = zipStore(entries);
      const html = await drop(archive);
      const offline = verifyArchiveFromStdin(entries, archive);
      const decoded = await readReproduceArchive(archive).catch((error) => error);

      assert.ifError(offline.error);
      assert.equal(offline.stderr, '');
      assert.match(html, /⚠️ 无法判定/);
      assert.doesNotMatch(html, /data-claim=|>PASS</);
      assert.equal(offline.status, 2, offline.stdout);
      assert.doesNotMatch(offline.stdout, /^PASS\s|\[c\d+\]/m);
      for (const output of [html, offline.stdout, decoded.message ?? '']) {
        assert.match(output, diagnostic);
        for (const name of names) assert.ok(output.includes(name), '诊断应保留原始路径：' + name);
      }
    });
  }

  for (const [label, entries] of [
    ['合法组合字符包装及同拼写显式目录', [...unicodeWrapped, { name: composed + '/', text: '' },
      attachment(composed + '/附件.txt')]],
    ['合法分解字符包装', files.map((entry) => ({ ...entry, name: decomposed + '/' + entry.name }))],
    ['NFC 不合并非规范等价字符', [...files, attachment('notes/A.txt'), attachment('notes/\uff21.txt'),
      attachment('notes/' + composed + '.txt'), attachment('notes/Cafe.txt')]],
    ['合法根目录', files],
    ['合法 ASCII 单层包装', wrapped],
    ...[['claims.json', 'CLAIMS.JSON'], ['report.md', 'Report.MD'], ['plan.json', 'PLAN.JSON'],
      ['run.json', 'RUN.JSON'], ['meta.json', 'META.JSON']]
      .map(([original, renamed]) => [renamed, move(files, original, renamed)]),
  ]) {
    await t.test('第四轮 NFC 回归 · ' + label, async () => {
      const archive = zipStore(entries);
      const html = await drop(archive);
      const offline = verifyRawArchive(entries, archive);
      assert.ifError(offline.error);
      assert.equal(offline.stderr, '');
      assert.match(html, /✅ 通过[\s\S]*stats\.mean/);
      assert.equal(offline.status, 0, offline.stdout);
      assert.match(offline.stdout, /stats\.mean.*声明 9.*重算 9/);
    });
  }
});
