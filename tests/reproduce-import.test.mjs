import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { buildReproducePackage } from '../src/export/package.js';
import { zipStore } from '../src/export/zip.js';
import { toDataset } from '../src/kernel/csv.js';
import { executePlan } from '../src/kernel/index.js';
import { readZip, findEntry } from '../src/kernel/unzip.js';

test('拖入复现包的审计判定', async (t) => {
  // 只替代 DOM，走实际的 drop 入口、解包、重算和对账流程。
  const elements = new Map();
  const downloads = [];
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        const classes = new Set(['hidden']);
        const events = new Map();
        elements.set(id, {
          value: '', innerHTML: '', textContent: '', events,
          classList: {
            add(name) { classes.add(name); },
            remove(name) { classes.delete(name); },
            contains(name) { return classes.has(name); },
            toggle(name, force = !classes.has(name)) { if (force) classes.add(name); else classes.delete(name); },
          },
          addEventListener(type, listener) { events.set(type, listener); },
          querySelector() { return null; },
          querySelectorAll() { return []; },
          scrollIntoView() {},
        });
      }
      return elements.get(id);
    },
    querySelector() { return null; },
    createElement() { return { click() { downloads.push({ url: this.href, filename: this.download }); } }; },
  };
  globalThis.document = document;
  t.after(() => { delete globalThis.document; });
  await import('../src/ui/app.js');
  const el = (id) => document.getElementById(id);
  const fire = (id, type, event = {}) => el(id).events.get(type)(event);
  assert.ok(el('dropzone').events.has('drop'));

  const rawCsv = 'x,y\n1,2\n2,4\n3,6\n4,8\n';
  const dataset = toDataset(rawCsv);
  const plan = { version: 1, steps: [{ id: 's1', op: 'describe', params: { column: 'x' } }] };
  const run = await executePlan(plan, dataset);
  const { files } = await buildReproducePackage({ rawCsv, dataset, plan, run, claims: [] });

  let dropCount = 0;
  async function dropFile(file) {
    await fire('dropzone', 'drop', { preventDefault() {}, dataTransfer: { files: [file] } });
    return elements.get('reproResult').innerHTML;
  }

  async function drop(entries, ready) {
    const file = new File([zipStore(entries)], `reprolab-test-${++dropCount}.zip`, { type: 'application/zip' });
    if (ready) {
      const read = file.arrayBuffer.bind(file);
      file.arrayBuffer = async () => { await ready; return read(); };
    }
    return dropFile(file);
  }

  function assertUndetermined(html, filenames) {
    assert.match(html, /无法判定/);
    for (const name of filenames) assert.ok(html.includes(name), `应指出 ${name}`);
    assert.doesNotMatch(html, />PASS<|逐位一致/);
    assert.doesNotMatch(elements.get('toast').textContent, /校验通过/);
  }

  await t.test('正常导出的 ZIP 通过全部五项检查', async () => {
    const html = await drop(files);
    assert.match(html, /✅ 通过 · 重算产物与确定性执行证据一致/);
    assert.match(html, /5\/5 项通过/);
    assert.equal(elements.get('toast').textContent, '复现包校验通过');
  });

  for (const missing of [['run.json'], ['meta.json'], ['run.json', 'meta.json'], ['data.csv'], ['plan.json']]) {
    await t.test(`缺少 ${missing.join('、')} 时无法判定`, async () => {
      const datasetBefore = elements.get('datasetInfo').innerHTML;
      assertUndetermined(await drop(files.filter((f) => !missing.includes(f.name))), missing);
      assert.equal(elements.get('datasetInfo').innerHTML, datasetBefore);
    });
  }

  for (const [name, text, kind] of [
    ['run.json', '', '文件为空'],
    ['run.json', 'null', '记录为空'],
    ['run.json', JSON.stringify({ artifactHash: run.artifactHash }), '缺少步骤'],
    ['run.json', JSON.stringify({ steps: run.steps }), '缺少产物哈希'],
    ['meta.json', 'null', '记录为空'],
    ['meta.json', '{', 'JSON 格式无效'],
    ['meta.json', JSON.stringify({ artifactHash: run.artifactHash }), '缺少数据哈希'],
  ]) {
    await t.test(`${name} ${kind}时无法判定`, async () => {
      const entries = files.map((f) => f.name === name ? { ...f, text } : f);
      assertUndetermined(await drop(entries), [name]);
    });
  }

  await t.test('不同名的执行记录不能充当 run.json', async () => {
    const entries = files.map((f) => f.name === 'run.json' ? { ...f, name: 'other-run.json' } : f);
    assertUndetermined(await drop(entries), ['run.json']);
  });

  await t.test('子目录内四份证据齐全即可通过界面校验', async () => {
    const entries = files.filter((f) => !['report.md', 'verify.mjs'].includes(f.name));
    const html = await drop(entries.map((f) => ({ ...f, name: `reprolab/${f.name}` })));
    assert.match(html, /5\/5 项通过/);
  });

  await t.test('证据齐全但数据变更时判为不符', async () => {
    const entries = files.map((f) => f.name === 'data.csv' ? { ...f, text: rawCsv.replace('4,8', '5,8') } : f);
    const html = await drop(entries);
    assert.match(html, /不符/);
    assert.match(html, />FAIL</);
    assert.doesNotMatch(html, /无法判定|逐位一致/);
  });

  await t.test('包内五项一致但独立重算结果不同时判为不符', async () => {
    const changedCsv = rawCsv.replace('4,8', '5,8');
    const pkg = await buildReproducePackage({ rawCsv: changedCsv, dataset: toDataset(changedCsv), plan, run, claims: [] });
    const html = await drop(pkg.files);
    assert.match(html, /5\/5 项通过/);
    assert.match(html, /不符/);
    assert.match(html, /与包内 run\.json 不一致/);
    assert.doesNotMatch(html, /无法判定|逐位一致/);
  });

  await t.test('较早拖入的完整包不会覆盖最新缺证据包的判定', async () => {
    const ready = Promise.withResolvers();
    const earlier = drop(files, ready.promise);
    const latest = await drop(files.filter((f) => f.name !== 'run.json'));
    ready.resolve();
    assertUndetermined(latest, ['run.json']);
    assert.equal(await earlier, latest);
  });

  for (const latestType of ['ZIP', 'CSV']) {
    await t.test(`旧包哈希晚返回时保留新 ${latestType} 的预览、状态与结论`, async (test) => {
      const latestCsv = 'x,y\n40,80\n60,120\n';
      const latestDataset = toDataset(latestCsv);
      const latestRun = await executePlan(plan, latestDataset);
      const latestPackage = await buildReproducePackage({ rawCsv: latestCsv, dataset: latestDataset, plan, run: latestRun, claims: [] });
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const previewReady = Promise.withResolvers();
      test.mock.method(document.getElementById('dataPreview').classList, 'toggle', () => previewReady.resolve());
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      test.mock.method(crypto.subtle, 'digest', async (algorithm, bytes) => {
        if (new TextDecoder().decode(bytes) === rawCsv) {
          entered.resolve();
          await release.promise;
        }
        return digest(algorithm, bytes);
      });

      const earlier = drop(files);
      try {
        await entered.promise;
        await (latestType === 'ZIP' ? drop(latestPackage.files) : dropFile(new File([latestCsv], 'latest.csv')));
        await previewReady.promise;
        const ids = ['datasetInfo', 'dataPreview', 'dataProfile', 'statusPill', 'reproResult', 'toast'];
        const snapshot = () => ids.map((id) => [elements.get(id).innerHTML, elements.get(id).textContent]);
        const latest = snapshot();
        assert.match(elements.get('dataPreview').innerHTML, /<td class="num">40<\/td>/);
        release.resolve();
        await earlier;
        assert.deepEqual(snapshot(), latest);
      } finally {
        release.resolve();
        await earlier;
      }
    });
  }

  for (const name of ['data.csv', 'plan.json', 'run.json', 'meta.json']) {
    await t.test(`重复必需证据 ${name} 时无法判定`, async () => {
      const file = files.find((f) => f.name === name);
      for (const duplicate of [file, { ...file, name: `nested\\${name.toUpperCase()}` }]) {
        const html = await drop([...files, duplicate]);
        assertUndetermined(html, [name]);
        assert.match(html, /重复/);
      }
    });
  }

  for (const field of ['id', 'op', 'output']) {
    await t.test(`run.json 步骤缺少 ${field} 时无法判定`, async () => {
      const entries = files.map((file) => {
        if (file.name !== 'run.json') return file;
        const record = JSON.parse(file.text);
        delete record.steps[0][field];
        return { ...file, text: JSON.stringify(record) };
      });
      assertUndetermined(await drop(entries), ['run.json', field]);
    });
  }

  for (const [filename, text, failure] of [
    ['data.csv', rawCsv.replace('x,y', 'z,y'), '数据 SHA-256'],
    ['plan.json', JSON.stringify({ ...plan, steps: [{ ...plan.steps[0], op: 'unknown' }] }), '白名单算子'],
    ['plan.json', JSON.stringify({ ...plan, steps: [{ id: 's1', op: 'drop_outliers', params: { column: 'x', k: 1.5, confirm: false } }] }), '破坏性算子已人工确认'],
  ]) {
    await t.test(`重算失败时保留已确认的矛盾（${failure}）`, async () => {
      const html = await drop(files.map((file) => file.name === filename ? { ...file, text } : file));
      assert.match(html, /不符/);
      assert.match(html, /重算失败/);
      assert.match(html, new RegExp(`${failure}[^<]*</td>\\s*<td><span[^>]*>FAIL</span>`));
      assert.doesNotMatch(html, /无法判定|逐位一致/);
    });
  }

  await t.test('五项对账一致但无法重算时无法判定', async () => {
    const changedCsv = rawCsv.replace('x,y', 'z,y');
    const pkg = await buildReproducePackage({ rawCsv: changedCsv, dataset: toDataset(changedCsv), plan, run, claims: [] });
    assertUndetermined(await drop(pkg.files), ['不存在列']);
  });

  const alternateCsv = 'x,y\n40,80\n60,120\n';
  const selectCsv = (text, name) => fire('fileInput', 'change', { target: { files: [new File([text], name)] } });
  const reset = () => fire('resetBtn', 'click');
  const auditCase = (rows) => ({ title: `报告 ${rows}`, plan, claims: [{ stepId: 's1', field: 'rowsUsed', value: rows }] });

  function holdDigest(test, predicate, failure) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let held = false;
    test.mock.method(crypto.subtle, 'digest', async (algorithm, bytes) => {
      if (!held && predicate(new TextDecoder().decode(bytes))) {
        held = true;
        entered.resolve();
        await release.promise;
        try {
          if (failure) throw failure;
          return await digest(algorithm, bytes);
        }
        finally { finished.resolve(); }
      }
      return digest(algorithm, bytes);
    });
    return { entered: entered.promise, release: release.resolve, finished: finished.promise };
  }

  for (const mode of ['单份', '批量']) {
    await t.test(`${mode}审计重算期间换数据，旧结果不得写回`, async (test) => {
      reset();
      await selectCsv(rawCsv, 'audit-A.csv');
      const gate = holdDigest(test, (text) => text.includes('"rows":4'));
      const input = mode === '单份' ? [4] : [4, 2];
      const auditFiles = input.map((rows) => new File([JSON.stringify(auditCase(rows))], `audit-${rows}.json`));
      el('auditJson').value = JSON.stringify(auditCase(4));
      const task = mode === '单份' ? fire('auditRun', 'click') : fire('auditFile', 'change', { target: { files: auditFiles } });
      try {
        await gate.entered;
        await selectCsv(alternateCsv, 'audit-B.csv');
      } finally {
        gate.release();
        await task;
      }
      assert.match(el('datasetInfo').innerHTML, /audit-B\.csv/);
      assert.match(el('statusPill').textContent, /已载入 2 行/);
      assert.ok(el('auditResult').classList.contains('hidden'));
      assert.ok(el('auditBatch').classList.contains('hidden'));
    });
  }

  await t.test('HTML 导出使用生成结果时的数据和哈希', async (test) => {
    reset();
    await selectCsv(rawCsv, 'export-A.csv');
    el('auditJson').value = JSON.stringify(auditCase(4));
    await fire('auditRun', 'click');
    const exportAudit = el('auditExport').events.get('click');
    let download;
    test.mock.method(URL, 'createObjectURL', (blob) => { download = blob; return 'blob:audited'; });
    test.mock.method(URL, 'revokeObjectURL', () => {});
    await selectCsv(alternateCsv, 'export-B.csv');
    exportAudit();
    const html = await download.text();
    assert.match(downloads.at(-1).filename, /^审计报告-.*\.html$/);
    assert.match(html, /export-A\.csv.*4 行/);
    assert.match(html, new RegExp(createHash('sha256').update(rawCsv).digest('hex')));
    assert.doesNotMatch(html, /export-B\.csv|数据集 2 行/);
  });

  await t.test('批量明细与 HTML 导出沿用批量审计的数据快照', async (test) => {
    reset();
    await selectCsv(rawCsv, 'batch.csv');
    const detail = { dataset: { batch: '1' }, events: new Map(), addEventListener(type, fn) { this.events.set(type, fn); } };
    test.mock.method(el('auditBatch'), 'querySelectorAll', () => [detail]);
    let download;
    test.mock.method(URL, 'createObjectURL', (blob) => { download = blob; return 'blob:batch-audit'; });
    test.mock.method(URL, 'revokeObjectURL', () => {});
    const first = auditCase(4);
    const second = { ...auditCase(4), title: '第二份报告' };
    const batch = [first, second].map((input, i) => new File([JSON.stringify(input)], `batch-${i}.json`));
    const dataHash = createHash('sha256').update(rawCsv).digest('hex');
    await fire('auditFile', 'change', { target: { files: batch } });
    assert.match(el('auditBatch').innerHTML, /2 份报告全部可复现/);
    assert.match(el('auditBatch').innerHTML, new RegExp(dataHash));
    detail.events.get('click')();
    assert.match(el('auditResult').innerHTML, /全部通过/);
    fire('auditExport', 'click');
    const html = await download.text();
    assert.match(html, /<h1>第二份报告<\/h1>/);
    assert.match(html, /batch\.csv.*4 行/);
    assert.match(html, new RegExp(dataHash));
  });

  for (const { label, zip, fail } of [
    { label: 'ZIP 读取迟到完成', zip: true, fail: false },
    { label: 'ZIP 读取迟到失败', zip: true, fail: true },
    { label: '文件选择 CSV 迟到完成', zip: false, fail: false },
    { label: '文件选择 CSV 迟到失败', zip: false, fail: true },
  ]) {
    await t.test(`重置后${label}不会恢复界面`, async () => {
      const gate = Promise.withResolvers();
      const file = zip ? new File([zipStore(files)], 'before-reset.zip') : new File([rawCsv], 'before-reset.csv');
      const read = file.arrayBuffer.bind(file);
      file.arrayBuffer = async () => { await gate.promise; if (fail) throw new Error('晚到读取失败'); return read(); };
      const task = zip ? dropFile(file) : fire('fileInput', 'change', { target: { files: [file] } });
      reset();
      gate.resolve();
      await task;
      assert.equal(el('statusPill').textContent, '未载入数据');
      assert.equal(el('dataPreview').innerHTML, '');
      assert.equal(el('reproResult').innerHTML, '');
      assert.ok(el('reproResult').classList.contains('hidden'));
      assert.equal(el('toast').textContent, '已重置');
    });
  }

  await t.test('重置会取消正在计算哈希的粘贴导入', async (test) => {
    const gate = holdDigest(test, (text) => text === rawCsv.trim());
    el('pasteInput').value = rawCsv;
    const task = fire('loadPaste', 'click');
    await gate.entered;
    reset();
    gate.release();
    await task;
    await gate.finished;
    await new Promise(setImmediate);
    assert.equal(el('dataPreview').innerHTML, '');
    assert.equal(el('statusPill').textContent, '未载入数据');
  });

  function rewriteJson(entries, name, rewrite) {
    return entries.map((entry) => {
      if (entry.name !== name) return entry;
      const value = JSON.parse(entry.text);
      rewrite(value);
      return { ...entry, text: JSON.stringify(value) };
    });
  }

  function offlineVerify(entries) {
    // 运行未改写的包内 ESM，保留真实 Node 退出码，仅把包文件放在内存中。
    const bootstrap = `
      import { registerHooks } from 'node:module';
      import { readFileSync } from 'node:fs';
      const entries = new Map(JSON.parse(readFileSync(0, 'utf8')));
      const script = 'fixture:/verify.mjs';
      const virtualFs = 'fixture:/fs.mjs';
      globalThis.readPackageFile = (url) => {
        const name = url.pathname.slice(1);
        if (!entries.has(name)) throw new Error(name + ' 缺失');
        return Buffer.from(entries.get(name), 'base64');
      };
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier === script) return { url: script, shortCircuit: true };
          if (context.parentURL === script && specifier === 'node:fs') return { url: virtualFs, shortCircuit: true };
          return next(specifier, context);
        },
        load(url, context, next) {
          if (url === script) {
            return { format: 'module', source: readPackageFile(new URL(url)), shortCircuit: true };
          }
          if (url === virtualFs) {
            return { format: 'module', source: 'export const readFileSync = globalThis.readPackageFile;', shortCircuit: true };
          }
          return next(url, context);
        },
      });
      await import(script);
    `;
    const input = entries.map(({ name, text, bytes }) => [name, Buffer.from(bytes ?? text).toString('base64')]);
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
      input: JSON.stringify(input), encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    return { code: result.status, output: result.stdout };
  }

  function captureDownload(test) {
    let download;
    test.mock.method(URL, 'createObjectURL', (blob) => { download = blob; return 'blob:regression'; });
    test.mock.method(URL, 'revokeObjectURL', () => {});
    return () => download;
  }

  const selectPlan = (file = new File([JSON.stringify(plan)], 'analysis.json')) =>
    fire('planFile', 'change', { target: { files: [file], value: file.name } });

  const selectAnalysisPlan = (value) => selectPlan(new File([JSON.stringify(value)], 'analysis.json'));
  const holdExecution = (test, failure) => holdDigest(test, (text) => text.startsWith('{"columns":['), failure);
  const nextPlan = { version: 1, steps: [{ id: 'new-step', op: 'describe', params: { column: 'y' } }] };

  for (const [button, label, target, success, holds] of [
    ['recheckBtn', '一致性重跑', 'recheckHint', /逐位一致/, (text) => text.startsWith('{"columns":[')],
    ['selfCheckBtn', '包内自校验', 'selfCheckBox', /全部通过/, (text) => text === rawCsv],
  ]) {
    for (const scenario of ['换数据且旧任务成功', '换数据且旧任务失败', '同一运行的旧任务失败']) {
      await t.test('第四轮 P1 ' + label + ' · ' + scenario, async (test) => {
        await reset();
        await selectCsv(rawCsv, 'check-a.csv');
        await selectPlan();
        await fire('runBtn', 'click');
        const error = scenario.endsWith('失败') ? new Error('旧校验失败') : undefined;
        const gate = holdDigest(test, holds, error);
        const earlier = Promise.resolve(fire(button, 'click')).catch((err) => err);
        const snapshot = () => [
          el(target).textContent, el(target).innerHTML, el('hashBox').textContent,
          el('toast').textContent, el('statusPill').textContent,
        ];
        let latest;
        try {
          await gate.entered;
          if (scenario.startsWith('换数据')) {
            await selectCsv(alternateCsv, 'check-b.csv');
            await selectAnalysisPlan(nextPlan);
            await fire('runBtn', 'click');
          }
          await fire(button, 'click');
          latest = snapshot();
          assert.match(latest.slice(0, 2).join(' '), success);
        } finally {
          gate.release();
          await earlier;
        }
        assert.deepEqual(snapshot(), latest);
        assert.equal(await earlier, undefined);
      });
    }
  }

  for (const fail of [false, true]) {
    await t.test('第四轮 P2 切换数据后旧导出' + (fail ? '失败静默' : '保留 ZIP 且不改新界面'), async (test) => {
      await reset();
      await selectCsv(rawCsv, 'export-a.csv');
      await selectPlan();
      await fire('runBtn', 'click');
      const downloaded = captureDownload(test);
      const gate = holdDigest(test, (text) => text === rawCsv, fail ? new Error('旧导出失败') : undefined);
      const earlier = Promise.resolve(fire('exportBtn', 'click')).catch((err) => err);
      const snapshot = () => ['hashBox', 'toast', 'statusPill'].map((id) => el(id).textContent);
      let latest;
      try {
        await gate.entered;
        await selectCsv(alternateCsv, 'export-b.csv');
        await selectAnalysisPlan(nextPlan);
        await fire('runBtn', 'click');
        latest = snapshot();
      } finally {
        gate.release();
        await earlier;
      }
      assert.deepEqual(snapshot(), latest);
      assert.equal(await earlier, undefined);
      if (fail) assert.equal(downloaded(), undefined);
      else {
        const zip = await readZip(new Uint8Array(await downloaded().arrayBuffer()));
        const read = (name) => new TextDecoder().decode(findEntry(zip, name));
        assert.equal(read('data.csv'), rawCsv);
        assert.deepEqual(JSON.parse(read('plan.json')), plan);
        assert.equal(JSON.parse(read('run.json')).artifactHash, run.artifactHash);
      }
    });
  }

  for (const fail of [false, true]) {
    await t.test('第四轮 P2 同一 CSV 的旧批次复制迟到' + (fail ? '失败' : '成功'), async (test) => {
      await reset();
      await selectCsv(rawCsv, 'batch-copy.csv');
      const selectBatch = (prefix, rows) => fire('auditFile', 'change', { target: {
        files: [1, 2].map((n) => new File([JSON.stringify({
          ...auditCase(rows), title: prefix + n,
        })], prefix + n + '.json')),
      } });
      await selectBatch('旧批次', 4);
      const gate = Promise.withResolvers();
      let copied;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true, value: { writeText(text) { copied = text; return gate.promise; } },
      });
      test.after(() => { delete navigator.clipboard; });
      const pending = fire('batchCopy', 'click');
      let latest;
      try {
        assert.match(copied, /旧批次2/);
        await selectBatch('新批次', 200);
        latest = el('toast').textContent;
        assert.match(latest, /2 份报告有问题/);
        assert.match(el('auditBatch').innerHTML, /新批次2/);
      } finally {
        if (fail) gate.reject(new Error('旧批次复制失败'));
        else gate.resolve();
        await pending;
      }
      assert.equal(el('toast').textContent, latest);
    });
  }

  await t.test('第四轮 P1 按数值解析后的原始 CSV、计划及执行记录通过离线校验与回导', async (test) => {
    await reset();
    const original = Buffer.from('\uFEFFweight,fee,baseline\n1kg,1千,2\n3kg,2千,3\n未知,12%,4\n');
    const source = toDataset(original.toString());
    const analysis = { version: 1, steps: [
      { id: 'weight', op: 'describe', params: { column: 'weight' } },
      { id: 'fee', op: 'describe', params: { column: 'fee' } },
    ] };
    const before = await executePlan(analysis, source);
    await selectCsv(original, 'units.csv');
    assert.match(el('dataPreview').innerHTML, /1kg/);
    assert.match(el('dataPreview').innerHTML, /1千/);
    for (const name of ['fee', 'weight']) {
      await fire('dataProfile', 'click', { target: { closest: () => ({ getAttribute: () => name }) } });
    }
    assert.match(el('dataPreview').innerHTML, />1000<\/td>/);
    assert.doesNotMatch(el('dataPreview').innerHTML, /1kg|1千|未知/);
    await selectAnalysisPlan(analysis);
    await fire('runBtn', 'click');
    const downloaded = captureDownload(test);
    await fire('exportBtn', 'click');
    const zip = new Uint8Array(await downloaded().arrayBuffer());
    const entries = await readZip(zip);
    const read = (name) => JSON.parse(new TextDecoder().decode(findEntry(entries, name)));
    const archived = read('plan.json'), saved = read('run.json'), meta = read('meta.json');
    assert.deepEqual(Buffer.from(findEntry(entries, 'data.csv')), original);
    assert.equal(meta.dataHash, createHash('sha256').update(original).digest('hex'));
    assert.deepEqual(saved.steps.map((step) => step.output.stats.mean), [2, 1004]);
    const offline = offlineVerify([...entries].map(([name, bytes]) => ({ name, bytes })));
    assert.equal(offline.code, 0, offline.output);
    assert.match(await dropFile(new File([zip], 'unit-replay.zip')), /✅ 通过/);
    assert.deepEqual(archived.numericColumns, ['weight', 'fee']);
    const replay = await executePlan(archived, source);
    const hashes = (result) => result.steps.map(({ inputHash, outputHash }) => [inputHash, outputHash]);
    assert.notDeepEqual(hashes(saved), hashes(before));
    assert.notEqual(saved.artifactHash, before.artifactHash);
    assert.deepEqual(hashes(saved), hashes(replay));
    assert.equal(meta.artifactHash, saved.artifactHash);
    assert.equal(replay.artifactHash, saved.artifactHash);

    const tampered = [...entries].map(([name, bytes]) => name === 'plan.json'
      ? { name, text: JSON.stringify({ ...archived, numericColumns: ['fee'] }) }
      : { name, bytes });
    assert.equal(offlineVerify(tampered).code, 1);
    assert.match(await drop(tampered), /❌ 不符/);
  });

  await t.test('第四轮 P1 明确记录数值列的计划在当前数据上重放自己的转换', async () => {
    await reset();
    await selectCsv('x,y\n1kg,2kg\n3kg,4kg\n', 'restore-units.csv');
    await fire('dataProfile', 'click', { target: { closest: () => ({ getAttribute: () => 'y' }) } });
    await selectAnalysisPlan({ ...plan, numericColumns: ['x'] });
    assert.match(el('dataPreview').innerHTML, /<td class="num">1<\/td>/);
    assert.match(el('dataPreview').innerHTML, /2kg/);
    assert.doesNotMatch(el('dataPreview').innerHTML, /1kg/);
    await fire('runBtn', 'click');
    assert.match(el('statusPill').textContent, /执行完成/);
  });

  const forceNumeric = (name) =>
    fire('dataProfile', 'click', { target: { closest: () => ({ getAttribute: () => name }) } });

  await t.test('遗留 P2 重名列转换被拒绝并保留数据、转换记录和计划', async (test) => {
    await reset();
    const csv = 'weight,weight,fee\n3kg,11kg,2元\n5kg,17kg,4元\n';
    const analysis = { version: 1, steps: [{ id: 'fee', op: 'describe', params: { column: 'fee' } }] };
    await selectCsv(csv, 'duplicate-headers.csv');
    await forceNumeric('fee');
    assert.match(el('toast').textContent, /fee 已按数值解析/);
    assert.match(el('dataPreview').innerHTML, /<td class="num">2<\/td>/);
    await selectAnalysisPlan(analysis);
    assert.match(el('toast').textContent, /已导入 1 步计划/);
    const preview = el('dataPreview').innerHTML;
    const profile = el('dataProfile').innerHTML;
    const planJson = el('planJson').textContent;
    assert.deepEqual(JSON.parse(planJson).numericColumns, ['fee']);
    assert.match(preview, /3kg.*11kg/);

    await forceNumeric('weight');
    assert.match(el('toast').textContent, /weight.*重名|重名.*weight/);
    assert.equal(el('dataPreview').innerHTML, preview);
    assert.equal(el('dataProfile').innerHTML, profile);
    assert.equal(el('planJson').textContent, planJson);
    assert.ok(!el('step3').classList.contains('hidden'));

    await selectAnalysisPlan(analysis);
    assert.match(el('toast').textContent, /已导入 1 步计划/);
    assert.deepEqual(JSON.parse(el('planJson').textContent).numericColumns, ['fee']);
    const downloaded = captureDownload(test);
    await fire('runBtn', 'click');
    await fire('exportBtn', 'click');
    const zip = new Uint8Array(await downloaded().arrayBuffer());
    const entries = await readZip(zip);
    const read = (name) => JSON.parse(new TextDecoder().decode(findEntry(entries, name)));
    const archived = read('plan.json');
    const saved = read('run.json');
    const replay = await executePlan(archived, toDataset(csv));
    assert.deepEqual(archived.numericColumns, ['fee']);
    assert.equal(saved.steps[0].output.stats.mean, 3);
    assert.equal(saved.artifactHash, replay.artifactHash);
    assert.match(await dropFile(new File([zip], 'unique-fee.zip')), /✅ 通过/);
    await assert.rejects(executePlan({ ...analysis, numericColumns: ['weight'] }, toDataset(csv)), /重名/);
  });

  const historyKey = 'reprolab.planHistory';
  function usePlanHistory(test, entries = []) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const storage = new Map([[historyKey, JSON.stringify(entries)]]);
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    });
    test.after(() => {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
      else delete globalThis.localStorage;
    });
    return () => JSON.parse(storage.get(historyKey)).map(({ plan }) => plan);
  }

  function restoreHistory(index) {
    fire('planHistoryBtn', 'click');
    assert.match(el('planHistory').innerHTML, new RegExp('data-restore="' + index + '"'));
    fire('planHistory', 'click', { target: { closest: () => ({ dataset: { restore: String(index) } }) } });
    assert.match(el('toast').textContent, /已恢复历史计划/);
  }

  await t.test('遗留 P2 不同转换列的同一步骤可分别恢复、执行、导出和回导', async (test) => {
    await reset();
    const readHistory = usePlanHistory(test);
    const csv = 'x,y\n1kg,20元\n3kg,40元\n';
    const plans = [
      { ...plan, question: '只转换 x', numericColumns: ['x'] },
      { ...plan, question: '只转换 y', numericColumns: ['y'] },
    ];
    await selectCsv(csv, 'history-units.csv');
    for (const entry of plans) await selectAnalysisPlan(entry);
    assert.deepEqual(readHistory(), [...plans].reverse());
    const downloaded = captureDownload(test);
    const packages = [];
    const stepHashes = (result) => result.steps.map(({ inputHash, outputHash }) => [inputHash, outputHash]);

    for (const index of [1, 0]) {
      const expected = plans[1 - index];
      restoreHistory(index);
      assert.deepEqual(JSON.parse(el('planJson').textContent), expected);
      assert.match(el('dataPreview').innerHTML, index === 1 ? /<td class="num">1<\/td><td class="">20元<\/td>/ : /<td class="">1kg<\/td><td class="num">20<\/td>/);
      await fire('runBtn', 'click');
      await fire('exportBtn', 'click');
      const zip = new Uint8Array(await downloaded().arrayBuffer());
      const entries = await readZip(zip);
      const read = (name) => JSON.parse(new TextDecoder().decode(findEntry(entries, name)));
      const saved = read('run.json');
      const replay = await executePlan(expected, toDataset(csv));
      assert.equal(new TextDecoder().decode(findEntry(entries, 'data.csv')), csv);
      assert.deepEqual(read('plan.json'), expected);
      assert.deepEqual(stepHashes(saved), stepHashes(replay));
      assert.equal(saved.artifactHash, replay.artifactHash);
      assert.equal(read('meta.json').artifactHash, saved.artifactHash);
      packages.push({ zip, run: saved });
    }
    assert.notEqual(packages[0].run.steps[0].inputHash, packages[1].run.steps[0].inputHash);
    assert.notEqual(packages[0].run.artifactHash, packages[1].run.artifactHash);
    for (const [index, { zip }] of packages.entries()) {
      assert.match(await dropFile(new File([zip], 'history-' + index + '.zip')), /✅ 通过/);
    }
  });

  await t.test('遗留 P2 历史对相同步骤及转换列去重，保留不同步骤和原列顺序', async (test) => {
    await reset();
    const readHistory = usePlanHistory(test, [{ at: 0, question: '旧计划', plan }]);
    await selectCsv(rawCsv, 'history-dedupe.csv');
    const explicitEmpty = { ...plan, question: '显式空列表', numericColumns: [] };
    const first = { ...plan, question: '先 x 后 y', numericColumns: ['x', 'y'] };
    const repeated = { ...first, question: '再次保存' };
    const differentSteps = { ...nextPlan, numericColumns: ['x', 'y'] };
    const reversedColumns = { ...first, numericColumns: ['y', 'x'] };
    for (const entry of [explicitEmpty, first, repeated, differentSteps, reversedColumns]) {
      await selectAnalysisPlan(entry);
      assert.match(el('toast').textContent, /已导入 1 步计划/);
    }
    assert.deepEqual(readHistory(), [reversedColumns, differentSteps, repeated, explicitEmpty]);
  });

  await t.test('遗留 P2 历史旧计划缺少转换字段时恢复原始数据', async (test) => {
    await reset();
    const readHistory = usePlanHistory(test, [{ at: 0, question: '旧计划', plan }]);
    const csv = 'x,y\n1kg,2\n3kg,4\n';
    await selectCsv(csv, 'history-legacy.csv');
    await forceNumeric('x');
    assert.doesNotMatch(el('dataPreview').innerHTML, /1kg/);
    restoreHistory(0);
    assert.deepEqual(JSON.parse(el('planJson').textContent), plan);
    assert.match(el('dataPreview').innerHTML, /1kg/);
    assert.deepEqual(readHistory(), [plan]);
    const downloaded = captureDownload(test);
    await fire('runBtn', 'click');
    await fire('exportBtn', 'click');
    const data = new Uint8Array(await downloaded().arrayBuffer());
    const entries = await readZip(data);
    const run = JSON.parse(new TextDecoder().decode(findEntry(entries, 'run.json')));
    assert.equal(run.artifactHash, (await executePlan(plan, toDataset(csv))).artifactHash);
  });

  function startPlanRead(value, failure) {
    const entered = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const file = new File([JSON.stringify(value)], 'delayed-plan.json');
    const read = file.text.bind(file);
    file.text = async () => {
      entered.resolve();
      await ready.promise;
      if (failure) throw failure;
      return read();
    };
    return { entered: entered.promise, pending: selectPlan(file), release: ready.resolve };
  }

  const planView = () => ({
    plan: el('planJson').textContent,
    timeline: el('timeline').innerHTML,
    hash: el('hashBox').textContent,
    status: el('statusPill').textContent,
    toast: el('toast').textContent,
    resultsVisible: !el('step4').classList.contains('hidden'),
    exportVisible: !el('step5').classList.contains('hidden'),
    runDisabled: el('runBtn').disabled,
    runHint: el('runHint').textContent,
  });

  for (const failure of [false, true]) {
    await t.test('第五轮 P2 历史计划执行后忽略旧文件读取的迟到' + (failure ? '失败' : '成功'), async (test) => {
      await reset();
      const readHistory = usePlanHistory(test);
      await selectCsv(rawCsv, 'history-selection.csv');
      await selectAnalysisPlan(nextPlan);
      const old = startPlanRead(plan, failure ? new Error('旧文件读取失败') : undefined);
      let before;
      try {
        await old.entered;
        restoreHistory(0);
        await fire('runBtn', 'click');
        before = planView();
        assert.deepEqual(JSON.parse(before.plan), nextPlan);
        assert.match(before.timeline, /new-step/);
        assert.match(before.status, /执行完成/);
        assert.ok(before.resultsVisible && before.exportVisible);
      } finally {
        old.release();
        await old.pending;
      }
      assert.deepEqual(planView(), before);
      assert.deepEqual(readHistory(), [nextPlan]);
      const downloaded = captureDownload(test);
      await fire('exportBtn', 'click');
      const entries = await readZip(new Uint8Array(await downloaded().arrayBuffer()));
      const read = (name) => new TextDecoder().decode(findEntry(entries, name));
      assert.equal(read('data.csv'), rawCsv);
      assert.deepEqual(JSON.parse(read('plan.json')), nextPlan);
      assert.equal(JSON.parse(read('run.json')).artifactHash, (await executePlan(nextPlan, dataset)).artifactHash);
    });
  }

  await t.test('第五轮 P2 没有被取代的计划读取正常导入', async (test) => {
    await reset();
    const readHistory = usePlanHistory(test);
    await selectCsv(rawCsv, 'normal-plan-read.csv');
    const read = startPlanRead(nextPlan);
    await read.entered;
    read.release();
    await read.pending;
    assert.deepEqual(JSON.parse(el('planJson').textContent), nextPlan);
    assert.match(el('toast').textContent, /已导入 1 步计划/);
    assert.deepEqual(readHistory(), [nextPlan]);
  });

  await t.test('第五轮 P2 两个在途文件读取只采用后选的计划', async (test) => {
    await reset();
    const readHistory = usePlanHistory(test);
    await selectCsv(rawCsv, 'two-plan-reads.csv');
    const first = startPlanRead(plan);
    const last = startPlanRead(nextPlan);
    let before;
    try {
      await Promise.all([first.entered, last.entered]);
      last.release();
      await last.pending;
      before = planView();
      assert.deepEqual(JSON.parse(before.plan), nextPlan);
      assert.match(before.toast, /已导入 1 步计划/);
    } finally {
      first.release();
      last.release();
      await Promise.all([first.pending, last.pending]);
    }
    assert.deepEqual(planView(), before);
    assert.deepEqual(readHistory(), [nextPlan]);
  });

  await t.test('第五轮 P2 连续恢复两份历史计划后旧读取不会解除最终任务的忙碌状态', async (test) => {
    await reset();
    usePlanHistory(test);
    await selectCsv(rawCsv, 'two-history-selections.csv');
    await selectAnalysisPlan(plan);
    await selectAnalysisPlan(nextPlan);
    const old = startPlanRead({ ...plan, steps: [{ ...plan.steps[0], id: 'late-plan' }] });
    const execution = holdExecution(test);
    let running;
    try {
      await old.entered;
      restoreHistory(0);
      assert.deepEqual(JSON.parse(el('planJson').textContent), nextPlan);
      restoreHistory(1);
      assert.deepEqual(JSON.parse(el('planJson').textContent), plan);
      running = fire('runBtn', 'click');
      await execution.entered;
      const before = planView();
      assert.equal(before.runDisabled, true);
      assert.match(before.runHint, /执行中/);
      old.release();
      await old.pending;
      assert.deepEqual(planView(), before);
    } finally {
      old.release();
      execution.release();
      await Promise.all([old.pending, running]);
    }
    const after = planView();
    assert.deepEqual(JSON.parse(after.plan), plan);
    assert.ok(after.resultsVisible && after.exportVisible);
    const expected = await executePlan(plan, dataset);
    assert.equal(after.hash, `产物总哈希：${expected.artifactHash}`);
    assert.equal(after.runDisabled, false);
  });

  await t.test('第五轮 P2 同一数据上点选生成新计划会废弃旧文件读取', async () => {
    await reset();
    await selectCsv(rawCsv, 'generated-plan-selection.csv');
    const old = startPlanRead(plan);
    let before;
    try {
      await old.entered;
      await fire('intentChips', 'click', { target: { closest: () => ({ dataset: { op: 'trend' } }) } });
      await fire('buildBtn', 'click');
      before = planView();
      assert.match(before.plan, /"op": "trend"/);
      assert.match(before.toast, /已生成/);
    } finally {
      old.release();
      await old.pending;
    }
    assert.deepEqual(planView(), before);
  });

  function mockPlanCompiler(test) {
    const readHistory = usePlanHistory(test);
    const endpoint = 'https://reprolab-fixture.invalid/compile';
    localStorage.setItem('reprolab.llmKey', 'fixture-only');
    localStorage.setItem('reprolab.llmEndpoint', endpoint);
    const calls = [];
    test.mock.method(globalThis, 'fetch', (url) => {
      assert.equal(url, endpoint);
      const response = Promise.withResolvers();
      calls.push(response);
      return response.promise;
    });
    return {
      readHistory,
      start(value) {
        const count = calls.length;
        el('question').value = value.question;
        const pending = fire('compileBtn', 'click');
        assert.equal(calls.length, count + 1);
        const { resolve } = calls[count];
        return {
          pending,
          succeed: () => resolve(Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] })),
          fail: () => resolve(new Response(null, { status: 503 })),
        };
      },
    };
  }

  const oldCompilePlan = { ...plan, question: '旧编译 A' };
  const newCompilePlan = { ...nextPlan, question: '新编译 B' };
  const compilerView = () => ({
    ...planView(),
    compileHint: el('compileHint').textContent,
    compileBusy: el('compileBtn').disabled,
  });

  for (const outcome of ['succeed', 'fail']) {
    await t.test('第六轮 P2 恢复并执行历史计划后丢弃旧编译的' + (outcome === 'succeed' ? '成功' : '失败'), async (test) => {
      await reset();
      const compiler = mockPlanCompiler(test);
      await selectCsv(rawCsv, 'compile-restore.csv');
      await selectAnalysisPlan(nextPlan);
      const old = compiler.start(oldCompilePlan);
      let before;
      try {
        restoreHistory(0);
        await fire('runBtn', 'click');
        before = compilerView();
        assert.deepEqual(JSON.parse(before.plan), nextPlan);
        assert.ok(before.resultsVisible && before.exportVisible);
      } finally {
        old[outcome]();
        await old.pending;
      }
      assert.deepEqual(compilerView(), before);
      assert.deepEqual(compiler.readHistory(), [nextPlan]);
      assert.equal(before.compileBusy, false);
      assert.equal(before.compileHint, '');
    });
  }

  for (const fileFirst of [false, true]) {
    await t.test('第六轮 P2 较晚选择的文件正常提交，' + (fileFirst ? '文件先完成' : '编译先完成'), async (test) => {
      await reset();
      const compiler = mockPlanCompiler(test);
      await selectCsv(rawCsv, 'compile-import.csv');
      const old = compiler.start(oldCompilePlan);
      const file = startPlanRead(nextPlan);
      try {
        await file.entered;
        if (fileFirst) {
          file.release();
          await file.pending;
        } else {
          old.succeed();
          await old.pending;
          assert.ok(el('step3').classList.contains('hidden'));
          assert.deepEqual(compiler.readHistory(), []);
        }
      } finally {
        old.succeed();
        file.release();
        await Promise.all([old.pending, file.pending]);
      }
      assert.deepEqual(JSON.parse(el('planJson').textContent), nextPlan);
      assert.match(el('toast').textContent, /已导入 1 步计划/);
      assert.deepEqual(compiler.readHistory(), [nextPlan]);
    });
  }

  await t.test('第六轮 P2 较晚启动的编译拦截旧文件读取', async (test) => {
    await reset();
    const compiler = mockPlanCompiler(test);
    await selectCsv(rawCsv, 'import-compile.csv');
    const file = startPlanRead(plan);
    await file.entered;
    const current = compiler.start(newCompilePlan);
    try {
      file.release();
      await file.pending;
      assert.ok(el('step3').classList.contains('hidden'));
      assert.deepEqual(compiler.readHistory(), []);
    } finally {
      current.succeed();
      await current.pending;
    }
    assert.deepEqual(JSON.parse(el('planJson').textContent), { ...newCompilePlan, engine: 'llm' });
  });

  await t.test('第六轮 P2 并发编译后选先完成，较早响应不覆盖编译结果', async (test) => {
    await reset();
    const compiler = mockPlanCompiler(test);
    await selectCsv(rawCsv, 'compile-compile.csv');
    const old = compiler.start(oldCompilePlan);
    const current = compiler.start(newCompilePlan);
    let before;
    try {
      current.succeed();
      await current.pending;
      before = compilerView();
      assert.deepEqual(JSON.parse(before.plan), { ...newCompilePlan, engine: 'llm' });
    } finally {
      old.succeed();
      current.succeed();
      await Promise.all([old.pending, current.pending]);
    }
    assert.deepEqual(compilerView(), before);
    assert.deepEqual(compiler.readHistory(), [{ ...newCompilePlan, engine: 'llm' }]);
  });

  for (const [label, supersede] of [
    ['重置', async () => reset()],
    ['换数据', async () => selectCsv(alternateCsv, 'compile-new-data.csv')],
    ['点选生成', async () => {
      await fire('intentChips', 'click', { target: { closest: () => ({ dataset: { op: 'trend' } }) } });
      await fire('buildBtn', 'click');
    }],
  ]) {
    await t.test('第六轮 P2 ' + label + '后丢弃旧编译', async (test) => {
      await reset();
      const compiler = mockPlanCompiler(test);
      await selectCsv(rawCsv, 'compile-old-data.csv');
      const old = compiler.start(oldCompilePlan);
      let before, history;
      try {
        await supersede();
        before = compilerView();
        history = compiler.readHistory();
      } finally {
        if (label === '换数据') old.fail();
        else old.succeed();
        await old.pending;
      }
      assert.deepEqual(compilerView(), before);
      assert.deepEqual(compiler.readHistory(), history);
      assert.equal(before.compileBusy, false);
    });
  }

  for (const outcome of ['succeed', 'fail']) {
    await t.test('第六轮 P2 旧编译的迟到' + (outcome === 'succeed' ? '成功' : '失败') + '不解除新编译忙碌状态', async (test) => {
      await reset();
      const compiler = mockPlanCompiler(test);
      await selectCsv(rawCsv, 'compile-busy.csv');
      const old = compiler.start(oldCompilePlan);
      const current = compiler.start(newCompilePlan);
      try {
        const before = compilerView();
        assert.equal(before.compileBusy, true);
        assert.equal(before.compileHint, '编译中…');
        old[outcome]();
        await old.pending;
        assert.deepEqual(compilerView(), before);
        assert.deepEqual(compiler.readHistory(), []);
      } finally {
        old[outcome]();
        current.succeed();
        await Promise.all([old.pending, current.pending]);
      }
      assert.deepEqual(JSON.parse(el('planJson').textContent), { ...newCompilePlan, engine: 'llm' });
      assert.equal(el('compileBtn').disabled, false);
    });
  }

  await t.test('第六轮 P2 当前编译失败仍可正常降级并由最新操作写回', async (test) => {
    await reset();
    const compiler = mockPlanCompiler(test);
    await selectCsv(rawCsv, 'compile-fallback.csv');
    const old = compiler.start(oldCompilePlan);
    const current = compiler.start({ ...newCompilePlan, question: '描述 y 的趋势' });
    let before, fallback;
    try {
      current.fail();
      await current.pending;
      before = compilerView();
      fallback = JSON.parse(before.plan);
      assert.equal(fallback.question, '描述 y 的趋势');
      assert.notEqual(fallback.engine, 'llm');
      assert.match(before.compileHint, /本地规则编译/);
    } finally {
      old.fail();
      current.fail();
      await Promise.all([old.pending, current.pending]);
    }
    assert.deepEqual(compilerView(), before);
    assert.deepEqual(compiler.readHistory(), [fallback]);
  });

  function sensitivityPlan(bins) {
    return {
      version: 1,
      question: '分箱 ' + bins,
      steps: [
        { id: 'hist', op: 'histogram', params: { column: 'x', bins } },
        ...plan.steps,
      ],
    };
  }

  function observeSensitivity(test) {
    const readHistory = usePlanHistory(test);
    const writes = test.mock.method(localStorage, 'setItem');
    return () => ({
      ...planView(),
      panel: el('sensBox').innerHTML,
      panelVisible: !el('sensBox').classList.contains('hidden'),
      buttonBusy: el('sensitivityBtn').ariaBusy,
      history: readHistory(),
      storedWrites: writes.mock.callCount(),
      downloads: downloads.length,
    });
  }

  function failSensitivity(test, target, maxFailures = Infinity) {
    const original = Array.prototype.flatMap;
    let failures = 0;
    Array.prototype.flatMap = function (...args) {
      // 在变体等待结束后失败，走界面自己的 catch，区别于变体的行内错误。
      if (failures < maxFailures && this[0]?.plan?.question === target.question && Array.isArray(this[0].cells)) {
        failures += 1;
        throw new Error('测试：敏感性汇总失败');
      }
      return original.apply(this, args);
    };
    test.after(() => { Array.prototype.flatMap = original; });
    return () => failures;
  }

  const sensA = sensitivityPlan(5);
  const sensB = sensitivityPlan(9);
  const startSensitivity = () => fire('sensitivityBtn', 'click');
  const prepareSensitivity = async (csv, analysis) => {
    await selectCsv(csv, 'sensitivity.csv');
    await selectAnalysisPlan(analysis);
    await fire('runBtn', 'click');
  };

  for (const [label, newerPlan, failOld] of [
    ['换数据后忽略旧敏感性成功', sensB, false],
    ['换数据后忽略旧敏感性失败', sensB, true],
    ['B 无可调参数时拒绝旧结果表格', nextPlan, false],
  ]) {
    await t.test('第七轮 P2 ' + label, async (test) => {
      await reset();
      const observe = observeSensitivity(test);
      const failures = failOld ? failSensitivity(test, sensA) : () => 0;
      await prepareSensitivity(rawCsv, sensA);
      const gate = holdExecution(test);
      const older = startSensitivity();
      let before;
      try {
        await gate.entered;
        await prepareSensitivity(alternateCsv, newerPlan);
        await startSensitivity();
        before = observe();
        assert.match(before.panel, newerPlan === nextPlan ? /没有可调参数/ : /分箱数 9 → 5/);
      } finally {
        gate.release();
        await older;
      }
      assert.equal(failures(), Number(failOld));
      assert.deepEqual(observe(), before);
    });
  }

  await t.test('第七轮 P2 同一主执行发起两次敏感性检验，先发任务不得覆盖后发结果', async (test) => {
    await reset();
    const observe = observeSensitivity(test);
    const failures = failSensitivity(test, sensA, 1);
    await prepareSensitivity(rawCsv, sensA);
    const gate = holdExecution(test);
    const older = startSensitivity();
    let before;
    try {
      await gate.entered;
      await startSensitivity();
      before = observe();
      assert.match(before.panel, /敏感性检验失败：测试：敏感性汇总失败/);
    } finally {
      gate.release();
      await older;
    }
    assert.equal(failures(), 1);
    assert.deepEqual(observe(), before);
  });

  await t.test('第七轮 P2 旧敏感性完成及清理不能解除新检验的忙碌状态', async (test) => {
    await reset();
    const observe = observeSensitivity(test);
    await prepareSensitivity(rawCsv, sensA);
    const oldGate = holdExecution(test);
    const older = startSensitivity();
    let newGate, newer;
    try {
      await oldGate.entered;
      newGate = holdExecution(test);
      newer = startSensitivity();
      await newGate.entered;
      const waiting = observe();
      assert.match(waiting.panel, /重跑中/);
      oldGate.release();
      await older;
      assert.deepEqual(observe(), waiting);
      assert.equal(waiting.buttonBusy, 'true');
    } finally {
      oldGate.release();
      newGate?.release();
      await Promise.all([older, newer]);
    }
    assert.equal(observe().buttonBusy, 'false');
    assert.match(observe().panel, /最大漂移/);
  });

  for (const op of ['重置', '恢复历史计划', '重新执行中', '重新执行完成']) {
    await t.test('第七轮 P2 ' + op + '使旧敏感性结果失效', async (test) => {
      await reset();
      const observe = observeSensitivity(test);
      await prepareSensitivity(rawCsv, nextPlan);
      await selectAnalysisPlan(sensA);
      await fire('runBtn', 'click');
      const oldGate = holdExecution(test);
      const older = startSensitivity();
      let before, newGate, newer;
      try {
        await oldGate.entered;
        if (op === '重置') await reset();
        else if (op === '恢复历史计划') {
          restoreHistory(1);
          await fire('runBtn', 'click');
          await startSensitivity();
        } else if (op === '重新执行中') {
          newGate = holdExecution(test);
          newer = fire('runBtn', 'click');
          await newGate.entered;
        } else await fire('runBtn', 'click');
        before = observe();
        oldGate.release();
        await older;
        assert.deepEqual(observe(), before);
        assert.equal(before.buttonBusy, 'false');
        assert.equal(before.panelVisible, op === '恢复历史计划');
      } finally {
        oldGate.release();
        newGate?.release();
        await Promise.all([older, newer]);
      }
    });
  }

  await t.test('第七轮敏感性正常对照：当前任务显示扰动变体与最大漂移', async (test) => {
    await reset();
    const observe = observeSensitivity(test);
    await prepareSensitivity(rawCsv, sensA);
    const before = observe();
    await startSensitivity();
    const after = observe();
    assert.match(after.panel, /分箱数 5 → 3/);
    assert.match(after.panel, /分箱数 5 → 10/);
    assert.match(after.panel, /最大漂移 0\.0%/);
    assert.ok(after.panelVisible);
    assert.deepEqual([after.plan, after.hash, after.storedWrites, after.downloads],
      [before.plan, before.hash, before.storedWrites, before.downloads]);
  });

  await t.test('第七轮敏感性正常对照：当前任务失败显示错误', async (test) => {
    await reset();
    const observe = observeSensitivity(test);
    const failures = failSensitivity(test, sensA);
    await prepareSensitivity(rawCsv, sensA);
    await startSensitivity();
    assert.equal(failures(), 1);
    assert.match(observe().panel, /敏感性检验失败：测试：敏感性汇总失败/);
    assert.equal(observe().toast, '敏感性检验失败：测试：敏感性汇总失败');
    assert.ok(observe().panelVisible);
  });

  await t.test('第三轮 P1 换数据和计划后，迟到执行不得生成混合 ZIP', async (test) => {
    await reset();
    await selectCsv(rawCsv, 'run-a.csv');
    await selectPlan();
    const gate = holdExecution(test);
    const earlier = fire('runBtn', 'click');
    try {
      await gate.entered;
      await selectCsv(alternateCsv, 'run-b.csv');
      await selectAnalysisPlan(nextPlan);
    } finally {
      gate.release();
      await earlier;
    }
    const downloaded = captureDownload(test);
    await fire('exportBtn', 'click');
    assert.equal(downloaded(), undefined, 'B 尚未执行，不能导出任何 ZIP');
    assert.ok(el('step4').classList.contains('hidden'));
    assert.ok(el('step5').classList.contains('hidden'));
    assert.doesNotMatch(el('statusPill').textContent, /执行完成/);

    await fire('runBtn', 'click');
    await fire('exportBtn', 'click');
    const zip = new Uint8Array(await downloaded().arrayBuffer());
    const entries = await readZip(zip);
    const read = (name) => new TextDecoder().decode(findEntry(entries, name));
    assert.equal(read('data.csv'), alternateCsv);
    assert.deepEqual(JSON.parse(read('plan.json')), nextPlan);
    assert.equal(JSON.parse(read('run.json')).steps[0].id, 'new-step');
    assert.match(await dropFile(new File([zip], 'run-b.zip')), /✅ 通过/);
  });

  await t.test('第三轮 P1 同数据换计划后，旧执行不能覆盖已完成的新执行', async (test) => {
    await reset();
    await selectCsv(rawCsv, 'same-data.csv');
    await selectPlan();
    const gate = holdExecution(test);
    const earlier = fire('runBtn', 'click');
    let currentHash;
    try {
      await gate.entered;
      await selectAnalysisPlan(nextPlan);
      await fire('runBtn', 'click');
      currentHash = el('hashBox').textContent;
      assert.match(currentHash, /产物总哈希：[0-9a-f]{64}/);
    } finally {
      gate.release();
      await earlier;
    }
    assert.equal(el('hashBox').textContent, currentHash);
    assert.match(el('timeline').innerHTML, /data-step="new-step"/);
  });

  for (const failure of [undefined, new Error('旧执行失败')]) {
    await t.test('第三轮 P1 重置后忽略执行的迟到' + (failure ? '错误' : '成功'), async (test) => {
      await reset();
      await selectCsv(rawCsv, 'reset-execution.csv');
      await selectPlan();
      const gate = holdExecution(test, failure);
      const earlier = fire('runBtn', 'click');
      try {
        await gate.entered;
        await reset();
      } finally {
        gate.release();
        await earlier;
      }
      assert.equal(el('toast').textContent, '已重置');
      assert.ok(el('step5').classList.contains('hidden'));
      assert.equal(el('hashBox').textContent, '');
    });
  }

  await t.test('第三轮 P1 点选生成新计划后不能导出上一份运行记录', async (test) => {
    await reset();
    await selectCsv(rawCsv, 'build-plan.csv');
    await selectPlan();
    await fire('runBtn', 'click');
    await fire('intentChips', 'click', { target: { closest: () => ({ dataset: { op: 'trend' } }) } });
    await fire('buildBtn', 'click');
    assert.match(el('planJson').textContent, /"op": "trend"/);
    const downloaded = captureDownload(test);
    await fire('exportBtn', 'click');
    assert.equal(downloaded(), undefined);
    assert.ok(el('step5').classList.contains('hidden'));
  });

  await t.test('第三轮 P1 撤回剔除期间不能导出旧记录，换数据后撤回结果失效', async (test) => {
    await reset();
    await selectCsv('x,y\n1,2\n2,4\n3,6\n4,8\n5,10\n100,12\n', 'before-undo.csv');
    await selectAnalysisPlan({ ...plan, steps: [
      { id: 'drop', op: 'drop_outliers', params: { column: 'x', k: 1.5, confirm: true } },
      ...plan.steps,
    ] });
    el('confirmDestructive').checked = true;
    await fire('confirmDestructive', 'change');
    await fire('runBtn', 'click');
    assert.match(el('droppedBox').innerHTML, /id="undoDrop"/);
    const gate = holdExecution(test);
    const earlier = fire('droppedBox', 'click', { target: { closest: () => ({}) } });
    const downloaded = captureDownload(test);
    let pendingExport;
    try {
      await gate.entered;
      await fire('exportBtn', 'click');
      pendingExport = downloaded();
      await selectCsv(alternateCsv, 'after-undo.csv');
      await selectAnalysisPlan(nextPlan);
    } finally {
      gate.release();
      await earlier;
    }
    assert.equal(pendingExport, undefined);
    assert.ok(el('step5').classList.contains('hidden'));
    assert.doesNotMatch(el('hashBox').textContent, /产物总哈希/);
    assert.doesNotMatch(el('toast').textContent, /撤回失败|已撤回/);
  });

  const markedColumn = '<i>&列名</i>';
  const markedId = '<b>"&步骤</b>';
  const markedPlan = { version: 1, steps: [
    { id: markedId, op: 'group_summary', params: { column: markedColumn, groupBy: 'group' } },
  ] };
  for (const surface of ['计划预览', '执行结果', '分析报告']) {
    await t.test('第三轮 P1 ' + surface + '将导入的步骤标识和参数作为纯文本', async (test) => {
      await reset();
      await selectCsv(markedColumn + ',group\n1,A\n2,B\n3,A\n4,B\n', 'plan-markers.csv');
      await selectAnalysisPlan(markedPlan);
      let html = el('planList').innerHTML;
      if (surface !== '计划预览') {
        await fire('runBtn', 'click');
        assert.match(el('statusPill').textContent, /执行完成/);
        html = ['timeline', 'claims', 'chart'].map((id) => el(id).innerHTML).join('\n');
      }
      if (surface === '分析报告') {
        const downloaded = captureDownload(test);
        await fire('exportReport', 'click');
        html = await downloaded().text();
      }
      assert.doesNotMatch(html, /<i>|<b>"/);
      assert.match(html, /&lt;b&gt;&quot;&amp;步骤&lt;\/b&gt;/);
      assert.match(html, /&lt;i&gt;&amp;列名&lt;\/i&gt;/);
    });
  }

  await t.test('P1 直接选择含 BOM 的 CSV，执行、导出后保留原始字节与摘要', async (test) => {
    await reset();
    const bytes = Buffer.from(`\uFEFF${rawCsv}`);
    const expectedHash = createHash('sha256').update(bytes).digest('hex');
    await selectCsv(bytes, 'original-bom.csv');
    assert.match(el('dataPreview').innerHTML, /<th>x</);
    await selectPlan();
    await fire('runBtn', 'click');
    assert.match(el('statusPill').textContent, /执行完成/);
    const downloaded = captureDownload(test);
    await fire('exportBtn', 'click');
    assert.match(downloads.at(-1).filename, /^reprolab-.*\.zip$/);
    const entries = await readZip(new Uint8Array(await downloaded().arrayBuffer()));
    const meta = JSON.parse(new TextDecoder().decode(findEntry(entries, 'meta.json')));
    assert.deepEqual({
      dataHash: meta.dataHash,
      previewHash: el('datasetInfo').innerHTML.includes(expectedHash.slice(0, 16)),
      csv: Buffer.from(findEntry(entries, 'data.csv')).toString('hex'),
    }, { dataHash: expectedHash, previewHash: true, csv: bytes.toString('hex') });
    assert.equal(offlineVerify([...entries].map(([name, bytes]) => ({ name, bytes }))).code, 0);
  });

  for (const change of ['重置', '换数据', '另选计划']) {
    for (const fail of [false, true]) {
      await t.test(`P1 ${change}后忽略计划导入的迟到${fail ? '错误' : '完成'}`, async () => {
        await reset();
        await selectCsv(rawCsv, 'plan-source.csv');
        const gate = Promise.withResolvers();
        const oldFile = new File([JSON.stringify(plan)], 'old-plan.json');
        const read = oldFile.text.bind(oldFile);
        oldFile.text = async () => {
          await gate.promise;
          if (fail) throw new Error('迟到计划读取错误');
          return read();
        };
        const pending = selectPlan(oldFile);
        if (change === '重置') await reset();
        else if (change === '换数据') await selectCsv(alternateCsv, 'new-source.csv');
        else {
          const newer = { ...plan, steps: [{ ...plan.steps[0], params: { column: 'y' } }] };
          await selectPlan(new File([JSON.stringify(newer)], 'new-plan.json'));
        }
        const current = () => ({
          notice: el('toast').textContent,
          visible: !el('step3').classList.contains('hidden'),
          plan: el('planList').innerHTML,
        });
        const expected = current();
        gate.resolve();
        await pending;
        assert.deepEqual(current(), expected);
      });
    }
  }

  const evidencePlan = { version: 1, steps: [
    { id: 'filter', op: 'filter_rows', params: { column: 'x', op: '>', value: 1 } },
    { id: 'log', op: 'transform_log', params: { column: 'y' } },
    { id: 'describe', op: 'describe', params: { column: 'x' } },
  ] };
  const evidenceRun = await executePlan(evidencePlan, dataset);
  const evidencePackage = await buildReproducePackage({ rawCsv, dataset, plan: evidencePlan, run: evidenceRun, claims: [] });

  await t.test('P1 正常多步骤包通过，界面只声明核对了确定性证据', async () => {
    assert.equal(offlineVerify(evidencePackage.files).code, 0);
    const html = await drop(evidencePackage.files);
    assert.match(html, /✅ 通过/);
    assert.match(html, /耗时不参与/);
    assert.doesNotMatch(html, /逐位一致/);
  });

  await t.test('P1 重跑校验接受耗时变化，且不改变原有产物哈希', async () => {
    const entries = rewriteJson(evidencePackage.files, 'run.json', (record) => { record.steps[2].ms = 123; });
    assert.equal(offlineVerify(entries).code, 0);
    assert.match(await drop(entries), /✅ 通过/);
    const saved = findEntry(await readZip(zipStore(entries)), 'run.json');
    assert.equal(JSON.parse(new TextDecoder().decode(saved)).artifactHash, evidenceRun.artifactHash);
  });

  for (const [field, edit] of [
    ['inputHash', (record) => { record.steps[2].inputHash = 'f'.repeat(64); }],
    ['outputHash', (record) => { record.steps[2].outputHash = 'e'.repeat(64); }],
    ['params', (record) => { record.steps[2].params.column = 'y'; }],
    ['filteredRows', (record) => { record.filteredRows = [3]; }],
    ['droppedRows', (record) => { record.droppedRows = [4]; }],
  ]) {
    const changed = rewriteJson(evidencePackage.files, 'run.json', edit);
    await t.test(`P1 离线校验拒绝格式有效但已改动的 ${field}`, () => {
      const { code, output } = offlineVerify(changed);
      assert.equal(code, 1, output);
      assert.match(output, new RegExp(`FAIL[^\n]*${field}`));
    });
    if (!field.endsWith('Hash')) {
      await t.test(`P1 ZIP 重算拒绝格式有效但已改动的 ${field}`, async () => {
        const html = await drop(changed);
        assert.match(html, /❌ 不符/);
        assert.match(html, new RegExp(`执行证据不符：[^<]*${field}`));
      });
    }
  }

  for (const surface of ['界面', '下载 HTML']) {
    await t.test(`P1 审计${surface}将声明值和重算值显示为纯文本`, async (test) => {
      await reset();
      const declared = `<b data-note="A&B">O'Reilly</b>`;
      const recomputed = '<i>&复核</i>';
      await selectCsv(`${recomputed},y\n1,2\n2,4\n`, 'markers.csv');
      const input = { ...auditCase(2),
        plan: { ...plan, steps: [{ ...plan.steps[0], params: { column: recomputed } }] },
        claims: [{ text: '列名', stepId: 's1', field: 'column', value: declared }],
      };
      const file = new File([JSON.stringify(input)], 'markers.json');
      await fire('auditFile', 'change', { target: { files: [file] } });
      await fire('auditRun', 'click');
      let html = el('auditResult').innerHTML;
      if (surface === '下载 HTML') {
        const downloaded = captureDownload(test);
        fire('auditExport', 'click');
        html = await downloaded().text();
      }
      assert.doesNotMatch(html, /<b data-note=|<i>&复核/);
      assert.ok(html.includes('<td class="num">&lt;b data-note=&quot;A&amp;B&quot;&gt;O&#39;Reilly&lt;/b&gt;</td>'));
      assert.ok(html.includes('<td class="num">&lt;i&gt;&amp;复核&lt;/i&gt;</td>'));
    });
  }

  for (const hash of ['格式无效', 0, null]) {
    await t.test(`P2 审计将 ${JSON.stringify(hash)} 标为声明哈希格式无效`, async (test) => {
      await reset();
      await selectCsv(rawCsv, 'audit-hash.csv');
      el('auditJson').value = JSON.stringify({ ...auditCase(4), expectedArtifactHash: hash });
      await fire('auditRun', 'click');
      const downloaded = captureDownload(test);
      fire('auditExport', 'click');
      for (const html of [el('auditResult').innerHTML, await downloaded().text()]) {
        assert.match(html, /声明哈希格式无效/);
        assert.doesNotMatch(html, /与报告声明不一致|全部通过/);
        assert.match(html, /通过 1 · 不符 0/);
      }
    });
  }

  await t.test('P2 批量审计单列声明哈希无效，保留结论通过计数', async () => {
    await reset();
    await selectCsv(rawCsv, 'batch-hash.csv');
    const inputs = [auditCase(4), { ...auditCase(4), title: '无效摘要', expectedArtifactHash: 'invalid' }];
    const files = inputs.map((input, i) => new File([JSON.stringify(input)], `case-${i}.json`));
    await fire('auditFile', 'change', { target: { files } });
    const html = el('auditBatch').innerHTML;
    assert.match(html, /声明哈希格式无效/);
    assert.match(html, /通过 2 · 不符 0/);
    assert.doesNotMatch(html, /份报告全部可复现/);
  });

  for (const button of ['copyPlan', 'auditCopy', 'batchCopy']) {
    for (const fail of [false, true]) {
      await t.test(`P2 ${button} 的迟到${fail ? '错误' : '成功'}保留重置提示`, async (test) => {
        await reset();
        await selectCsv(rawCsv, 'clipboard.csv');
        if (button === 'copyPlan') await selectPlan();
        if (button === 'auditCopy') {
          el('auditJson').value = JSON.stringify(auditCase(4));
          await fire('auditRun', 'click');
        }
        if (button === 'batchCopy') {
          const auditFiles = ['first.json', 'second.json'].map((name) => new File([JSON.stringify(auditCase(4))], name));
          await fire('auditFile', 'change', { target: { files: auditFiles } });
        }
        const gate = Promise.withResolvers();
        let written;
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true, value: { writeText(text) { written = text; return gate.promise; } },
        });
        test.after(() => { delete navigator.clipboard; });
        const pending = fire(button, 'click');
        assert.ok(written);
        await reset();
        if (fail) gate.reject(new Error('迟到的剪贴板拒绝'));
        else gate.resolve();
        await pending;
        assert.equal(el('toast').textContent, '已重置');
      });
    }
  }

  for (const updated of [false, true]) {
    await t.test(`BOM 原始字节哈希与包内 verify.mjs 一致（摘要${updated ? '匹配' : '未更新'}）`, async () => {
      const bomCsv = `\uFEFF${rawCsv}`;
      const dataHash = createHash('sha256').update(bomCsv).digest('hex');
      let entries = files.map((file) => file.name === 'data.csv' ? { ...file, text: bomCsv } : file);
      if (updated) entries = rewriteJson(entries, 'meta.json', (meta) => { meta.dataHash = dataHash; });
      const { code, output } = offlineVerify(entries);
      assert.equal(code, updated ? 0 : 1);
      assert.match(output, new RegExp(`${updated ? 'PASS' : 'FAIL'} +数据 SHA-256`));
      const html = await drop(entries);
      assert.match(html, updated ? /✅ 通过 · 重算产物与确定性执行证据一致/ : /不符/);
      assert.match(el('datasetInfo').innerHTML, new RegExp(dataHash.slice(0, 16)));
      assert.match(el('dataPreview').innerHTML, /<th>x</);
    });
  }

  await t.test('字节形式导出的 BOM CSV 与 meta 和 verify.mjs 一致', async () => {
    const bytes = new TextEncoder().encode(`\uFEFF${rawCsv}`);
    const pkg = await buildReproducePackage({ rawCsv: bytes, dataset, plan, run, claims: [] });
    const archived = await readZip(zipStore(pkg.files));
    assert.deepEqual(findEntry(archived, 'data.csv'), bytes);
    assert.equal(pkg.dataHash, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(offlineVerify(pkg.files).code, 0);
    assert.match(await drop(pkg.files), /✅ 通过 · 重算产物与确定性执行证据一致/);
  });

  for (const field of ['excludedRows', 'inputHash', 'outputHash']) {
    await t.test(`缺少执行证据 ${field} 时无法判定`, async () => {
      const entries = rewriteJson(files, 'run.json', (record) => {
        delete (field === 'excludedRows' ? record : record.steps[0])[field];
      });
      assertUndetermined(await drop(entries), [field]);
    });
  }

  await t.test('包内 verify.mjs 也将缺失的排除行证据归类为无法判定', () => {
    const entries = rewriteJson(files, 'run.json', (record) => { delete record.excludedRows; });
    const { code, output } = offlineVerify(entries);
    assert.equal(code, 2);
    assert.match(output, /无法判定.*excludedRows/);
  });

  await t.test('排除行列表格式正确但与独立重算不一致时判不符', async () => {
    const entries = rewriteJson(files, 'run.json', (record) => { record.excludedRows = [2]; });
    const html = await drop(entries);
    assert.match(html, /不符/);
    assert.match(html, /执行证据不符：excludedRows/);
  });

  for (const field of ['inputHash', 'outputHash']) {
    await t.test(`步骤 ${field} 格式有效但与实际重算不一致`, async () => {
      const entries = rewriteJson(files, 'run.json', (record) => { record.steps[0][field] = 'f'.repeat(64); });
      const html = await drop(entries);
      assert.match(html, /不符/);
      assert.match(html, new RegExp(field));
      assert.doesNotMatch(html, /逐位一致|无法判定/);
    });
  }

  await t.test('格式错误的 SHA-256 无法判定，并显示包名及旧预览来源', async () => {
    await selectCsv(rawCsv, 'previous.csv');
    const entries = rewriteJson(files, 'meta.json', (meta) => { meta.dataHash = 'not-a-hash'; });
    const html = await dropFile(new File([zipStore(entries)], 'invalid-sha.zip'));
    assertUndetermined(html, ['invalid-sha.zip', 'dataHash', 'previous.csv']);
    assert.match(el('datasetInfo').innerHTML, /previous\.csv/);
  });

  await t.test('报告缺少声明值时无法复现对应结论', async () => {
    await selectCsv(rawCsv, 'claim.csv');
    const input = auditCase(4);
    delete input.claims[0].value;
    el('auditJson').value = JSON.stringify(input);
    await fire('auditRun', 'click');
    assert.match(el('auditResult').innerHTML, /不符 0 · 无法复现 1/);
    assert.match(el('auditResult').innerHTML, /缺少.*声明值/);
  });

  for (const name of ['data.csv', 'plan.json', 'run.json', 'meta.json']) {
    await t.test(`两个不同子目录中的 ${name} 两种 ZIP 条目顺序均拒绝`, async () => {
      const entry = files.find((file) => file.name === name);
      const rest = files.filter((file) => file !== entry);
      const a = { ...entry, name: `first/${name}` };
      const b = { ...entry, name: `second\\${name.toUpperCase()}` };
      for (const [first, last] of [[a, b], [b, a]]) {
        const html = await drop([first, ...rest, last]);
        assertUndetermined(html, [name]);
        assert.match(html, /重复/);
      }
    });
  }
});
