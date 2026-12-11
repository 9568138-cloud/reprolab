import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { licensedInput, officialInput } from './input-fixtures.mjs';
import { join } from 'node:path';
import test from 'node:test';
import { buildReproducePackage } from '../src/export/package.js';
import { zipStore } from '../src/export/zip.js';
import { toDataset } from '../src/kernel/csv.js';
import { decodeTextBuffer } from '../src/kernel/decode.js';
import { executePlan } from '../src/kernel/index.js';
import { findEntry, readZip } from '../src/kernel/unzip.js';
import { buildClaims } from '../src/planner.js';

const rawCsv = officialInput('cross');
const dataset = toDataset(decodeTextBuffer(rawCsv).text);
const group = { id: 'city-summary', op: 'group_summary', params: { groupBy: '城市', column: '新建商品住宅指数' } };
const missing = { id: 'missing-values', op: 'missing_report', params: { column: '新建商品住宅指数' } };

async function exportPackage(...steps) {
  const plan = { version: 1, steps };
  const run = await executePlan(plan, dataset);
  const pkg = await buildReproducePackage({ rawCsv, dataset, plan, run, claims: buildClaims(plan, run.steps) });
  return { ...pkg, plan, run };
}

function editFile(entries, filename, edit) {
  assert.ok(entries.some((entry) => entry.name === filename), filename);
  return entries.map((entry) => entry.name === filename ? { ...entry, text: edit(entry.text) } : entry);
}

function editJson(entries, filename, edit) {
  return editFile(entries, filename, (text) => {
    const data = JSON.parse(text);
    edit(data);
    return JSON.stringify(data);
  });
}

function changeCityCount(entries) {
  return editFile(entries, 'report.md', (text) => {
    const changed = text.replace(/<!--reprolab:field=groupCount-->70/, '<!--reprolab:field=groupCount-->71');
    assert.notEqual(changed, text, '应修改报告里的城市数量');
    return changed;
  });
}

function refreshReportHash(entries) {
  return editJson(entries, 'meta.json', (meta) => {
    meta.reportHash = createHash('sha256').update(entries.find(({ name }) => name === 'report.md').text).digest('hex');
  });
}

async function offlineVerify(entries) {
  const extracted = await readZip(zipStore(entries));
  const directory = mkdtempSync(join(process.cwd(), '.reprolab-p02-'));
  const written = [];
  try {
    for (const [name, bytes] of extracted) {
      assert.match(name, /^(?:old-copy\/REPORT\.MD|[a-z]+\.(?:csv|json|md|mjs))$/);
      if (name === 'old-copy/REPORT.MD') mkdirSync(join(directory, 'old-copy'));
      const path = join(directory, name);
      writeFileSync(path, bytes, { flag: 'wx' });
      written.push(path);
    }
    const result = spawnSync(process.execPath, [join(directory, 'verify.mjs')], { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    return { code: result.status, output: result.stdout };
  } finally {
    for (const path of written) unlinkSync(path);
    if (extracted.has('old-copy/REPORT.MD')) rmdirSync(join(directory, 'old-copy'));
    rmdirSync(directory);
  }
}

test('导出报告结论保存原文、声明值和真实步骤引用', async () => {
  const { files, run } = await exportPackage(group);
  const archive = await readZip(zipStore(files));
  assert.deepEqual(findEntry(archive, 'data.csv'), Uint8Array.from(rawCsv));
  assert.ok(findEntry(archive, 'claims.json'), 'ZIP 包含 claims.json');
  const manifest = JSON.parse(new TextDecoder().decode(findEntry(archive, 'claims.json')));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.claims.length, 1);
  assert.match(manifest.claims[0].text, /70\s*城/);
  assert.deepEqual(manifest.claims[0].refs.find((ref) => ref.field === 'groupCount'),
    { stepId: 'city-summary', field: 'groupCount', value: 70 });
  assert.equal(run.steps[0].output.groupCount, 70);
  assert.match(new TextDecoder().decode(findEntry(archive, 'report.md')), /reprolab:field=groupCount-->70/);
});

test('独立运行解压后的 verify.mjs 逐条输出三态及证据', async (t) => {
  const { files } = await exportPackage(group, missing);
  await t.test('原包两个结论均通过', async () => {
    const result = await offlineVerify(files);
    assert.equal(result.code, 0);
    assert.match(result.output, /通过.*c5/);
    assert.match(result.output, /通过.*c8/);
    assert.match(result.output, /city-summary.*group_summary.*groupCount.*70.*70/);
  });
  await t.test('只改报告，定位 71 城与独立重算的 70 城', async () => {
    const result = await offlineVerify(changeCityCount(files));
    assert.equal(result.code, 1);
    assert.match(result.output, /不符.*c5/);
    assert.match(result.output, /通过.*c8/);
    assert.match(result.output, /city-summary.*group_summary.*groupCount.*71.*70/);
  });
  await t.test('缺失结构化结论时返回无法判定', async () => {
    const result = await offlineVerify(files.filter(({ name }) => name !== 'claims.json'));
    assert.equal(result.code, 2);
    assert.match(result.output, /无法判定.*c5/);
    assert.match(result.output, /claims\.json/);
  });
  await t.test('缺少执行记录仍逐条输出无法判定', async () => {
    const result = await offlineVerify(files.filter(({ name }) => name !== 'run.json'));
    assert.equal(result.code, 2);
    assert.match(result.output, /无法判定.*c5.*run\.json/);
    assert.match(result.output, /无法判定.*c8.*run\.json/);
  });
  await t.test('报告结论区外的 Markdown 改动也会被发现', async () => {
    const entries = editFile(files, 'report.md', (text) => text + '\n结论另记为 71 城。\n');
    const result = await offlineVerify(entries);
    assert.equal(result.code, 1);
    assert.match(result.output, /report\.md.*SHA-256.*不一致/);
    assert.match(result.output, /通过.*c5/);
  });
  await t.test('证据哈希与独立重算矛盾时定位到对应结论', async () => {
    const result = await offlineVerify(editJson(files, 'run.json', (run) => {
      run.steps[0].outputHash = 'f'.repeat(64);
    }));
    assert.equal(result.code, 1);
    assert.match(result.output, /不符.*c5/);
    assert.match(result.output, /第 1 步 outputHash/);
  });
});

test('新版离线脚本按同一内核重放带 BOM 的数值转换和上游筛选', async () => {
  const bytes = new TextEncoder().encode('\uFEFF城市,金额\n甲,2万元\n乙,1万元\n丙,0.5万元\n');
  const source = toDataset(decodeTextBuffer(bytes).text);
  const plan = {
    version: 1, numericColumns: ['金额'],
    steps: [
      { id: 'filter', op: 'filter_rows', params: { column: '金额', op: '>=', value: 10000 } },
      { ...group, params: { groupBy: '城市', column: '金额' } },
      { id: 'describe', op: 'describe', params: { column: '金额' } },
    ],
  };
  const run = await executePlan(plan, source);
  const { files } = await buildReproducePackage({ rawCsv: bytes, dataset: source, plan, run, claims: buildClaims(plan, run.steps) });
  assert.deepEqual(findEntry(await readZip(zipStore(files)), 'data.csv'), bytes);
  const result = await offlineVerify(files);
  assert.equal(result.code, 0);
  assert.match(result.output, /通过.*c9/);
  assert.match(result.output, /通过.*c5/);
  assert.match(result.output, /city-summary.*group_summary.*groupCount.*声明 2 · 重算 2/);
});

test('离线脚本支持相关性、Welch t 和派生显示字段', async () => {
  const bytes = licensedInput('sample-data/iris.csv');
  const source = toDataset(decodeTextBuffer(bytes).text);
  const plan = { version: 1, steps: [
    { id: 'correlation', op: 'correlate', params: { x: 'sepal_length_cm', y: 'petal_length_cm' } },
    { id: 'linear', op: 'fit_linear', params: { x: 'sepal_length_cm', y: 'petal_length_cm' } },
    { id: 'compare', op: 'ttest', params: { groupBy: 'species', column: 'petal_length_cm', groupA: 'setosa', groupB: 'versicolor' } },
    { id: 'histogram', op: 'histogram', params: { column: 'petal_length_cm', bins: 8 } },
  ] };
  const run = await executePlan(plan, source);
  const { files } = await buildReproducePackage({ rawCsv: bytes, dataset: source, plan, run, claims: buildClaims(plan, run.steps) });
  const result = await offlineVerify(files);
  assert.equal(result.code, 0);
  for (const id of ['c1', 'c2', 'c4', 'c7']) assert.match(result.output, new RegExp(`通过.*${id}`));
  assert.match(result.output, /compare.*ttest.*pPhrase.*run\.json 输出字段 p/);
});

test('数据中的字面占位符不会改写报告原文或造成重复字段', async () => {
  const csv = '城市,均价{{topMean}}\n地区 {{groupCount}},2\n其他,1\n';
  const source = toDataset(csv);
  const plan = { version: 1, steps: [{ ...group, params: { groupBy: '城市', column: '均价{{topMean}}' } }] };
  const run = await executePlan(plan, source);
  const { files } = await buildReproducePackage({ rawCsv: csv, dataset: source, plan, run, claims: buildClaims(plan, run.steps) });
  const manifest = JSON.parse(files.find(({ name }) => name === 'claims.json').text);
  assert.match(manifest.claims[0].text, /均价\{\{topMean\}\} 均值最高的是「地区 \{\{groupCount\}\}」/);
  const result = await offlineVerify(files);
  assert.equal(result.code, 0);
  assert.match(result.output, /通过.*c5/);
});

test('真实 ZIP 导入处理器展示逐条结论与计算证据', async (t) => {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        innerHTML: '', textContent: '', events: new Map(),
        classList: { add() {}, remove() {}, toggle() {} },
        addEventListener(event, handler) { this.events.set(event, handler); },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        scrollIntoView() {},
      });
      return elements.get(id);
    },
    querySelector() { return null; },
  };
  globalThis.document = document;
  t.after(() => { delete globalThis.document; });
  await import('../src/ui/app.js');

  async function drop(entries) {
    const file = new File([zipStore(entries)], '报告复现.zip', { type: 'application/zip' });
    await elements.get('dropzone').events.get('drop')({ preventDefault() {}, dataTransfer: { files: [file] } });
    return elements.get('reproResult').innerHTML;
  }

  function row(html, id) {
    return html.match(new RegExp(`<tr[^>]+data-claim="${id}"[\\s\\S]*?</tr>`))?.[0] ?? '';
  }

  const single = await exportPackage(group);
  const multiple = await exportPackage(group, missing);
  await t.test('单条结论通过并带完整定位', async () => {
    const html = await drop(single.files);
    const city = row(html, 'c5');
    assert.match(city, /通过/);
    assert.match(city, /city-summary[\s\S]*group_summary/);
    assert.match(city, /groupCount[\s\S]*?>70<[\s\S]*?>70</);
    assert.match(city, new RegExp(single.run.steps[0].inputHash));
    assert.match(city, new RegExp(single.run.steps[0].outputHash));
    assert.match(html, new RegExp(single.dataHash));
  });
  await t.test('报告正文改为 71 城时分别判不符和通过', async () => {
    const html = await drop(changeCityCount(multiple.files));
    const city = row(html, 'c5');
    assert.match(city, /71\s*城/);
    assert.match(city, /不符/);
    assert.match(city, /groupCount[\s\S]*?>71<[\s\S]*?>70</);
    assert.match(row(html, 'c8'), /通过/);
    assert.doesNotMatch(elements.get('toast').textContent, /校验通过/);
  });
  await t.test('仅改结构化声明也会定位到分组统计', async () => {
    const entries = editJson(single.files, 'claims.json', ({ claims }) => {
      claims[0].refs.find((ref) => ref.field === 'groupCount').value = 71;
    });
    const city = row(await drop(entries), 'c5');
    assert.match(city, /不符/);
    assert.match(city, /groupCount[\s\S]*?>71<[\s\S]*?>70</);
  });
  await t.test('报告与结构化声明同时改为同一个错误数字仍不符', async () => {
    const entries = editJson(changeCityCount(single.files), 'claims.json', ({ claims }) => {
      claims[0].text = claims[0].text.replace('70 城', '71 城');
      claims[0].refs.find((ref) => ref.field === 'groupCount').value = 71;
    });
    const city = row(await drop(entries), 'c5');
    assert.match(city, /不符/);
    assert.match(city, /groupCount[\s\S]*?>71<[\s\S]*?>70</);
  });
  await t.test('同条结论有缺项时仍保留已确认的字段不符', async () => {
    const entries = editJson(changeCityCount(single.files), 'claims.json', ({ claims }) => {
      claims[0].refs = claims[0].refs.filter((ref) => ref.field !== 'topN');
    });
    const city = row(await drop(entries), 'c5');
    assert.match(city, /不符/);
    assert.match(city, /groupCount[\s\S]*?>71<[\s\S]*?>70</);
  });
  await t.test('缺失声明、缺失报告和错误字段绑定分别无法判定', async () => {
    const wrongField = editJson(single.files, 'claims.json', ({ claims }) => { claims[0].refs[0].field = 'unknown'; });
    for (const entries of [single.files.filter((f) => f.name !== 'claims.json'), single.files.filter((f) => f.name !== 'report.md'), wrongField]) {
      assert.match(row(await drop(entries), 'c5'), /无法判定/);
    }
  });
  await t.test('新版包丢失报告证据和结论标记时不能按旧包通过', async () => {
    const entries = editJson(single.files.filter(({ name }) => !['claims.json', 'report.md'].includes(name)),
      'meta.json', (meta) => { delete meta.reportClaimsVersion; });
    const html = await drop(entries);
    assert.match(row(html, 'c5'), /无法判定/);
    assert.doesNotMatch(elements.get('toast').textContent, /校验通过/);
  });
  await t.test('改动执行证据会显示步骤和差异', async () => {
    const entries = editJson(single.files, 'run.json', (run) => { run.steps[0].outputHash = 'f'.repeat(64); });
    const html = await drop(entries);
    assert.match(html, /执行证据不符：第 1 步 outputHash/);
    assert.match(row(html, 'c5'), /不符/);
  });
  await t.test('旧包保留 P0-01 的通过结果，并说明没有结构化结论', async () => {
    const legacy = await buildReproducePackage({ rawCsv, dataset, plan: single.plan, run: single.run, claims: [] });
    const entries = editJson(legacy.files, 'meta.json', (meta) => {
      meta.reprolab = '1.1.0';
      delete meta.reportClaimsVersion;
    });
    const html = await drop(entries);
    assert.match(html, /通过 · 重算产物与确定性执行证据一致/);
    assert.match(html, /旧版复现包.*未逐条核验/);
    assert.equal(row(html, 'c5'), '');
  });

  async function compareBoth(entries, exit, check) {
    const html = await drop(entries);
    const offline = await offlineVerify(entries);
    check(html, offline.output);
    assert.equal(offline.code, exit);
  }

  await t.test('P1-1 缺报告哈希仍保留可核对的数字矛盾', async () => {
    const entries = editJson(changeCityCount(multiple.files), 'meta.json', (meta) => { delete meta.reportHash; });
    await compareBoth(entries, 1, (html, output) => {
      assert.match(row(html, 'c5'), /groupCount[\s\S]*?>71<[\s\S]*?>70[\s\S]*?>不符</);
      assert.match(html, /缺少有效的报告 SHA-256/);
      assert.match(output, /不符.*c5[\s\S]*groupCount.*71.*70/);
      assert.match(output, /缺少有效的报告 SHA-256/);
    });
  });

  await t.test('P1-1 重复 c8 只影响 c8，c5 的 71 对 70 保留', async () => {
    const entries = editJson(refreshReportHash(changeCityCount(multiple.files)), 'claims.json', ({ claims }) => {
      claims.push(claims.find(({ id }) => id === 'c8'));
    });
    await compareBoth(entries, 1, (html, output) => {
      assert.match(row(html, 'c5'), /groupCount[\s\S]*?>71<[\s\S]*?>70[\s\S]*?>不符</);
      assert.match(row(html, 'c8'), /无法判定[\s\S]*重复/);
      assert.match(output, /不符.*c5[\s\S]*无法判定.*c8.*重复/);
    });
  });

  await t.test('P1-1 结构化文件被拒绝时，仍保留可单独绑定的正文矛盾', async () => {
    const entries = editFile(refreshReportHash(changeCityCount(multiple.files)), 'claims.json', (text) =>
      text.replace('"value": 0', '"value": 1, "value": 0'));
    await compareBoth(entries, 1, (html, output) => {
      assert.match(row(html, 'c5'), /groupCount[\s\S]*?>71<[\s\S]*?>70[\s\S]*?>不符</);
      assert.match(row(html, 'c8'), /无法判定/);
      assert.match(output, /重复 JSON 键[\s\S]*不符.*c5/);
    });
  });

  await t.test('P1-1 执行记录哈希无效时仍独立重算可定位的矛盾', async () => {
    const entries = editJson(refreshReportHash(changeCityCount(multiple.files)), 'run.json', (run) => {
      run.steps[0].outputHash = 'invalid';
    });
    await compareBoth(entries, 1, (html, output) => {
      assert.match(row(html, 'c5'), /groupCount[\s\S]*?>71<[\s\S]*?>70[\s\S]*?>不符</);
      assert.match(row(html, 'c8'), /无法判定/);
      assert.match(output, /outputHash[\s\S]*不符.*c5[\s\S]*无法判定.*c8/);
    });
  });

  await t.test('P1-1 缺运行记录时也保留已确认的报告文件哈希矛盾', async () => {
    const entries = editFile(multiple.files.filter(({ name }) => name !== 'run.json'), 'report.md',
      (text) => text + '\n额外说明。\n');
    await compareBoth(entries, 1, (html, output) => {
      assert.match(html, /不符[\s\S]*run\.json[\s\S]*报告|不符[\s\S]*报告[\s\S]*run\.json/);
      assert.match(html, /report\.md.*SHA-256.*不一致/);
      assert.match(output, /report\.md.*SHA-256.*不一致/);
    });
  });

  await t.test('P1-2 报告区外额外陈述重新取哈希后仍显式标为未核验', async () => {
    const entries = refreshReportHash(editFile(multiple.files, 'report.md', (text) => text + '\n> 审阅结论：共 71 城。\n'));
    await compareBoth(entries, 2, (html, output) => {
      assert.match(row(html, 'c5'), /通过/);
      assert.match(html, /无法判定[\s\S]*结论区外[\s\S]*未核验/);
      assert.match(output, /结论区外.*未核验/);
    });
  });

  await t.test('P1-2 生成时间或耗时字段不能把区外陈述变成正常说明', async () => {
    const { generatedAt } = JSON.parse(single.files.find(({ name }) => name === 'meta.json').text);
    const sentence = '> 审阅结论：共 71 城。';
    const time = editJson(editFile(single.files, 'report.md', (text) =>
      text.replace(generatedAt, generatedAt + '\n' + sentence)), 'meta.json', (meta) => { meta.generatedAt += '\n' + sentence; });
    const ms = single.run.steps[0].ms;
    const elapsed = editJson(editFile(single.files, 'report.md', (text) =>
      text.replace(` | ${ms} |\n`, ` | ${ms} |\n${sentence}\n`)), 'run.json', (run) => {
      run.steps[0].ms = `${ms} |\n${sentence}\n`;
    });
    for (const entries of [time, elapsed]) {
      await compareBoth(refreshReportHash(entries), 2, (html, output) => {
        assert.match(row(html, 'c5'), /通过/);
        assert.match(html, /结论区外[\s\S]*未核验/);
        assert.match(output, /结论区外.*未核验/);
      });
    }
  });

  await t.test('P1-2 自带说明、标题、CRLF 和空行不影响逐条核验', async () => {
    const entries = refreshReportHash(editFile(single.files, 'report.md', (text) =>
      text.replaceAll('\n', '\r\n').replace('## 如何校验与独立复现', '\r\n## 如何校验与独立复现')));
    await compareBoth(entries, 0, (html, output) => {
      assert.match(row(html, 'c5'), /通过/);
      assert.doesNotMatch(html + output, /结论区外存在额外或变更/);
    });
  });

  await t.test('P2-1 新版包不能通过声称零条结论降级', async () => {
    const entries = editJson(single.files.filter(({ name }) => !['claims.json', 'report.md'].includes(name)),
      'meta.json', (meta) => { meta.reportClaimsVersion = 0; });
    await compareBoth(entries, 2, (html, output) => {
      assert.match(row(html, 'c5'), /无法判定/);
      assert.doesNotMatch(elements.get('toast').textContent, /校验通过/);
      assert.match(output, /无法判定.*c5/);
    });
  });

  await t.test('P2-1 伪造的首版空报告说明不会让新版描述统计绕过结论验证', async () => {
    const { files } = await exportPackage({ id: 'stats', op: 'describe', params: { column: '新建商品住宅指数' } });
    const entries = editJson(editFile(files.filter(({ name }) => name !== 'claims.json'), 'report.md', () =>
      '# 任意文字\n\n## 结论（每条都能回溯到计算步骤）\n\n（本次执行没有生成可验证结论。）\n'),
    'meta.json', (meta) => { meta.reprolab = '1.2.0'; meta.reportClaimsVersion = 0; delete meta.reportHash; });
    await compareBoth(entries, 2, (html, output) => {
      assert.match(html, /无法判定/);
      assert.doesNotMatch(elements.get('toast').textContent, /校验通过/);
      assert.match(output, /无法判定|缺少受支持/);
    });
  });

  await t.test('P2-2 JSON 对象拒绝重复成员，包括等价的 Unicode 键', async () => {
    const entries = editFile(single.files, 'claims.json', (text) => text.replace('"value": 70', '"value": 71, "v\\u0061lue": 70'));
    await compareBoth(entries, 2, (html, output) => {
      assert.match(html, /无法判定[\s\S]*重复 JSON 键/);
      assert.match(output, /重复 JSON 键.*value/);
    });
  });

  await t.test('P2-3 合法步骤 ID、多行标题和 HTML 问题保持字面文本', async () => {
    const plan = { version: 1, question: '说明\n## 结论（每条都能回溯到计算步骤）\n<b>字面文本</b>',
      steps: [{ ...group, id: 'city · 出处：name\u2028\u2029后缀' }] };
    const run = await executePlan(plan, dataset);
    const pkg = await buildReproducePackage({ rawCsv, dataset, plan, run, claims: buildClaims(plan, run.steps) });
    const headings = pkg.report.match(/^## 结论（每条都能回溯到计算步骤）$/gm);
    const html = await drop(pkg.files);
    const offline = await offlineVerify(pkg.files);
    assert.equal(headings?.length, 1);
    assert.doesNotMatch(pkg.report, /<b>字面文本<\/b>/);
    assert.match(row(html, 'c5'), /city · 出处：name[\s\S]*>通过</);
    assert.equal(offline.code, 0);
    assert.match(offline.output, /通过.*c5/);
  });

  await t.test('P2-4 两次筛选和描述统计分别有可核对的结论', async () => {
    const csv = 'x,y\n1,2\n2,4\n3,6\n4,8\n5,10\n';
    const source = toDataset(csv);
    const plan = { version: 1, steps: [
      { id: 'first', op: 'filter_rows', params: { column: 'x', op: '>=', value: 2 } },
      { id: 'second', op: 'filter_rows', params: { column: 'x', op: '>=', value: 4 } },
      { id: 'stats', op: 'describe', params: { column: 'y' } },
      { id: 'plot', op: 'scatter', params: { x: 'x', y: 'y' } },
    ] };
    const run = await executePlan(plan, source);
    const pkg = await buildReproducePackage({ rawCsv: csv, dataset: source, plan, run, claims: buildClaims(plan, run.steps) });
    await compareBoth(pkg.files, 0, (html, output) => {
      assert.match(html, /保留 4 行/);
      assert.match(html, /保留 2 行/);
      assert.match(html, /均值 9/);
      assert.match(html, /未逐条核验[\s\S]*plot[\s\S]*scatter/);
      assert.match(output, /first.*kept.*声明 4.*重算 4/);
      assert.match(output, /second.*kept.*声明 2.*重算 2/);
      assert.match(output, /stats.*stats\.mean/);
      assert.match(output, /未逐条核验.*plot.*scatter/);
    });
  });

  await t.test('P2-5 旧包的重复可选报告附件不阻断执行证据对账', async () => {
    const pkg = await buildReproducePackage({ rawCsv, dataset, plan: single.plan, run: single.run, claims: [] });
    const legacy = editJson(pkg.files, 'meta.json', (meta) => {
      meta.reprolab = '1.1.0';
      delete meta.reportClaimsVersion;
    });
    const entries = [...legacy, { name: 'old-copy/REPORT.MD', text: '可选旧报告副本' }];
    const html = await drop(entries);
    assert.match(html, /通过 · 重算产物与确定性执行证据一致/);
    assert.equal((await offlineVerify(entries)).code, 0);
  });
});
