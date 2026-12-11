import assert from 'node:assert/strict';
import test from 'node:test';
import { toDataset } from '../src/kernel/csv.js';
import { executePlan } from '../src/kernel/index.js';

test('敏感性检验界面', async (t) => {
  // 只替代 DOM，通过页面事件执行实际计划和敏感性检验。
  const elements = new Map();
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
  };
  globalThis.document = document;
  t.after(() => { delete globalThis.document; });
  await import('../src/ui/app.js');

  const el = (id) => document.getElementById(id);
  const fire = (id, type, event = {}) => el(id).events.get(type)(event);
  const linearCsv = 'x,y\n10,10\n11,11\n12,12\n13,13\n14,14\n';
  const histogram = { id: 's1', op: 'histogram', params: { column: 'x', bins: 8 } };
  const fit = { id: 's2', op: 'fit_linear', params: { x: 'x', y: 'y' } };
  const filter = { id: 's1', op: 'filter_rows', params: { column: 'x', op: '>', value: 10 } };

  async function checkSensitivity(csv, steps) {
    const plan = { version: 1, steps };
    const expectedRun = await executePlan(plan, toDataset(csv));
    el('pasteInput').value = csv;
    await fire('loadPaste', 'click');
    await fire('planFile', 'change', { target: { files: [new File([JSON.stringify(plan)], 'plan.json')] } });
    assert.equal(await fire('runBtn', 'click'), true);
    const { textContent: hash } = el('hashBox');
    const { textContent: status } = el('statusPill');
    const { innerHTML: chart } = el('chart');
    const { textContent: displayedPlan } = el('planJson');
    assert.equal(hash, `产物总哈希：${expectedRun.artifactHash}`);
    assert.match(status, /执行完成/);
    assert.equal(el('sensBox').classList.contains('hidden'), true);

    const pending = fire('sensitivityBtn', 'click');
    assert.equal(el('sensitivityBtn').ariaBusy, 'true');
    await pending;
    assert.equal(el('sensitivityBtn').ariaBusy, 'false');
    assert.equal(el('sensBox').classList.contains('hidden'), false);
    assert.equal(el('step4').classList.contains('hidden'), false);
    assert.equal(el('step5').classList.contains('hidden'), false);
    assert.equal(el('runBtn').disabled, false);
    assert.equal(el('hashBox').textContent, hash);
    assert.equal(el('statusPill').textContent, status);
    assert.equal(el('chart').innerHTML, chart);
    assert.equal(el('planJson').textContent, displayedPlan);
    return { html: el('sensBox').innerHTML, notice: el('toast').textContent, noticeClass: el('toast').className };
  }

  function assertIndeterminate(html, notice, noticeClass) {
    assert.match(html, /<b(?: class="")?>无法判定稳定性<\/b>/);
    assert.match(html, /没有可判的结论类数字/);
    assert.match(html, /最大漂移 0\.0% · 翻盘 0 处（无可判项时的默认值）/);
    assert.doesNotMatch(html, /结论不稳/);
    assert.match(notice, /没有可判定的结论.*不能据此认定稳定或不稳定/);
    assert.doesNotMatch(notice, /结论会变|写明/);
    assert.equal(noticeClass, 'toast warn');
  }

  await t.test('只有直方图时无法判定，保留两条成功变体和过程量', async () => {
    const { html, notice, noticeClass } = await checkSensitivity(linearCsv, [histogram]);
    assert.match(html, /原计划（基线）/);
    for (const bins of [4, 16]) {
      assert.match(html, new RegExp(`分箱数 8 → ${bins}</td><td class="num hint">5<span class="hint">（过程量）</span></td>[\\s\\S]*?无可判项`));
    }
    assert.doesNotMatch(html, /跑不起来|>失败</);
    assertIndeterminate(html, notice, noticeClass);
  });

  await t.test('筛选扰动使回归斜率翻转时仍判为结论不稳', async () => {
    const { html, notice, noticeClass } = await checkSensitivity(linearCsv.replace('10,10', '10,100'), [filter, fit]);
    assert.match(html, /<b class="bad">✗ 结论不稳<\/b>/);
    assert.match(html, /筛选阈值 10 → 9(?:(?!<\/tr>)[\s\S])*?>翻盘</);
    assert.equal(notice, '换参数后结论会变，得在报告里写明');
    assert.equal(noticeClass, 'toast warn');
  });

  await t.test('筛选扰动保持相同斜率和拟合优度时仍判为稳健', async () => {
    const { html, notice, noticeClass } = await checkSensitivity(linearCsv, [filter, fit]);
    assert.match(html, /<b(?: class="")?>✓ 结论稳健<\/b>/);
    assert.equal((html.match(/>稳定</g) || []).length, 2);
    assert.equal(notice, '结论稳健');
    assert.equal(noticeClass, 'toast ok');
  });

  await t.test('小幅漂移仍显示轻微敏感', async () => {
    const { html, notice, noticeClass } = await checkSensitivity(linearCsv.replace('10,10', '10,11'), [filter, fit]);
    assert.match(html, /<b(?: class="")?>△ 轻微敏感<\/b>/);
    assert.match(html, />漂移</);
    assert.equal(notice, '结论轻微敏感');
    assert.equal(noticeClass, 'toast ok');
  });

  await t.test('没有可调参数时保留原提示和操作入口', async () => {
    const { html, notice, noticeClass } = await checkSensitivity(linearCsv, [fit]);
    assert.match(html, /<b>这个计划没有可调参数<\/b>/);
    assert.match(html, /加一步「剔除异常点」再试/);
    assert.doesNotMatch(html, /<table/);
    assert.equal(notice, '这个计划里没有可调的数值参数');
    assert.equal(noticeClass, 'toast warn');
  });

  await t.test('部分变体失败时保留错误和成功变体的判定', async () => {
    const { html, notice } = await checkSensitivity(linearCsv.replace('14,14\n', ''), [filter, fit]);
    assert.match(html, /✓ 结论稳健/);
    assert.match(html, /筛选阈值 10 → 9(?:(?!<\/tr>)[\s\S])*?>稳定</);
    assert.match(html, /筛选阈值 10 → 11<\/td><td colspan="\d+">跑不起来：有效样本不足 3 个，无法拟合<\/td>.*>失败</);
    assert.equal(notice, '结论稳健');
  });

  await t.test('所有变体失败时保留两条错误，且无法判定稳定性', async () => {
    const csv = 'x,y,z\n1,1,10\n2,2,10\n3,3,10\n4,4,12\n';
    const exactFilter = { ...filter, params: { column: 'z', op: '==', value: 10 } };
    const { html, notice, noticeClass } = await checkSensitivity(csv, [exactFilter, fit]);
    assert.equal((html.match(/跑不起来：有效样本不足 3 个，无法拟合/g) || []).length, 2);
    assert.equal((html.match(/>失败</g) || []).length, 2);
    assertIndeterminate(html, notice, noticeClass);
  });
});
