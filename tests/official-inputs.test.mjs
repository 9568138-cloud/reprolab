import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toDataset } from '../src/kernel/csv.js';
import { auditReport } from '../src/audit.js';
import { officialInput, verifyInputBytes, licensedInput } from './input-fixtures.mjs';

test('官方输入缺失或字节改变时有明确 BLOCKED 指示', () => {
  assert.throws(() => officialInput('cross', ''), /BLOCKED.*REPROLAB_OFFICIAL_DATA_DIR/);
  assert.throws(() => verifyInputBytes(Buffer.from('tampered'), 'F'.repeat(64), 'test'), /BLOCKED.*SHA-256/);
});

test('批准的北京日均实测数据不与合成夹具混用', () => {
  const data = toDataset(licensedInput('sample-data/beijing-aotizhongxin-daily-2014.csv').toString('utf8'));
  assert.equal(data.rowCount, 153);
  assert.deepEqual(data.columns.map(c => c.name), ['date','o3_ug_m3','temperature_c','wind_speed_m_s']);
  assert.equal(data.rows.filter(row => row[1] === '' || row[1] == null).length, 3);
});

test('国家统计局固定 2025 窗口的审计保留三态与产物指纹', async () => {
  const cross = toDataset(officialInput('cross').toString('utf8'));
  const dataset = toDataset(officialInput('annual').toString('utf8'));
  assert.equal(cross.rowCount, 70);
  assert.equal(dataset.rowCount, 840);
  const keys = new Set(dataset.rows.map(row => row[0] + ':' + row[1]));
  assert.equal(keys.size, 840);
  const audit = JSON.parse(readFileSync(new URL('fixtures/audit-case.json', import.meta.url), 'utf8'));
  const { summary, results } = await auditReport({ dataset, ...audit });
  assert.deepEqual([summary.ok, summary.mismatch, summary.unreproducible], [3,1,1]);
  assert.equal(summary.hashMatches, true);
  assert.deepEqual(results.map(r => r.verdict), ['ok','ok','ok','mismatch','unreproducible']);
  assert.equal(results[3].declared, 71);
  assert.equal(results[3].actual, 70);
  assert.equal(results[4].stepId, 's9');
});

