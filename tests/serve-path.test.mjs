import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { licensedInput } from './input-fixtures.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const host = '127.0.0.1';
const sample = '鸢尾花 样本%#.csv';
const iris = licensedInput('sample-data/iris.csv');
const assets = [
  { url: '/', file: 'index.html', type: 'text/html; charset=utf-8' },
  { url: '/sample-data/' + encodeURIComponent(sample), file: 'sample-data/' + sample, type: 'text/csv; charset=utf-8', bytes: iris },
  { url: '/src/styles.css', file: 'src/styles.css', type: 'text/css; charset=utf-8' },
  { url: '/src/ui/app.js', file: 'src/ui/app.js', type: 'text/javascript; charset=utf-8' },
];

async function availablePort() {
  const reservation = createServer().listen(0, host);
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  return port;
}

function request(port, path) {
  return new Promise((resolve, reject) => {
    const req = get({ host, port, path }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => resolve({
        status: response.statusCode, type: response.headers['content-type'], body: Buffer.concat(chunks),
      }));
    });
    req.once('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('HTTP request timed out')));
  });
}

async function checkServer(directory, cwd) {
  const port = await availablePort();
  const child = spawn(process.execPath, [join(directory, 'serve.mjs'), String(port)], {
    cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = new Promise((resolve) => child.once('close', resolve));
  let log = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
  try {
    await once(child, 'spawn');
    const startupMessage = 'http://' + host + ':' + port;
    for (let attempt = 0; attempt < 100 && !log.includes(startupMessage); attempt += 1) {
      assert.equal(child.exitCode, null, log);
      assert.equal(child.signalCode, null, log);
      await delay(30);
    }
    assert.ok(log.includes(startupMessage), 'server did not start: ' + log);

    const responses = await Promise.all(assets.map(({ url }) => request(port, url)));
    assert.deepEqual(responses.map(({ status }) => status), assets.map(() => 200),
      'HTTP status for home, CSV, CSS, and JavaScript in ' + directory + ' (cwd ' + cwd + ')');
    for (const [index, asset] of assets.entries()) {
      const expected = asset.bytes ?? await readFile(new URL('../' + asset.file, import.meta.url));
      assert.ok(expected.length, asset.file + ' fixture must not be empty');
      assert.equal(responses[index].type, asset.type, asset.url);
      assert.deepEqual(responses[index].body, expected, asset.url);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    await assert.rejects(request(port, '/'), { code: 'ECONNREFUSED' });
  }
}

async function removeFixture(parent, directory) {
  const actual = await realpath(directory);
  assert.equal(actual, directory);
  assert.equal(dirname(actual), parent);
  await rm(actual, { recursive: true });
}

test('static files resolve relative to serve.mjs on different extraction paths', async (t) => {
  const tempParent = await realpath(tmpdir());
  const temporary = await mkdtemp(join(tempParent, 'reprolab-serve-'));
  t.after(() => removeFixture(tempParent, temporary));
  // An optional existing parent allows the Windows acceptance run to use exact drive-root paths.
  const extractionParent = process.env.REPROLAB_SERVE_TEST_ROOT
    ? await realpath(resolve(process.env.REPROLAB_SERVE_TEST_ROOT))
    : temporary;
  const otherDirectory = join(temporary, 'different-cwd');
  await mkdir(otherDirectory);

  for (const [name, parent] of [
    ['ReproLabTest', extractionParent],
    ['ReproLab Test', extractionParent],
    ['ReproLab测试', extractionParent],
    ['ReproLab%#', temporary],
  ]) {
    await t.test(name, async (subtest) => {
      const directory = join(parent, name);
      await mkdir(directory);
      subtest.after(() => removeFixture(parent, directory));
      for (const { file, bytes } of [{ file: 'serve.mjs' }, ...assets]) {
        const target = join(directory, file);
        await mkdir(dirname(target), { recursive: true });
        if (bytes) {
          await writeFile(target, bytes, { flag: 'wx' });
        } else {
          await copyFile(new URL('../' + file, import.meta.url), target, constants.COPYFILE_EXCL);
        }
      }
      await checkServer(directory, directory);
      await checkServer(directory, otherDirectory);
    });
  }
});
