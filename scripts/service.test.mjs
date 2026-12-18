import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModelSquareService } from '../service.js';
import { updateSnapshot } from './manual-update.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

test('local service stays idle on open and runs one authorized update only after POST', async () => {
  let calls = 0;
  let release;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const service = createModelSquareService({
    root,
    options: { port: 0 },
    update: async () => {
      calls++;
      started();
      await gate;
      return {
        snapshotDate: '2099-01-02',
        models: 999,
        prices: 888,
        changes: { modelsAdded: 2, modelsRemoved: 1, pricesChanged: 3 },
      };
    },
  });
  await service.start();
  const base = `http://127.0.0.1:${service.port}`;
  try {
    const health = await fetch(`${base}/_model_square/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { app: 'magpie-model-square', protocol: 1 });
    const page = await fetch(`${base}/?uiOrigin=${encodeURIComponent(base)}`);
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy') || '';
    assert.match(csp, /connect-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-eval/);
    const html = await page.text();
    const token = JSON.parse(html.match(/window\.__MODEL_SQUARE__=(\{[^<]+\});<\/script>/)?.[1] || '{}').token;
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.match(html, /id="update-snapshot"/);
    assert.equal(calls, 0);

    const unauthorized = await fetch(`${base}/api/update`, { method: 'POST', headers: { Origin: base }, body: '{}' });
    assert.equal(unauthorized.status, 401);
    const crossOrigin = await fetch(`${base}/api/update`, {
      method: 'POST',
      headers: { Origin: 'https://example.invalid', Authorization: `Bearer ${token}` },
      body: '{}',
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal(calls, 0);

    const request = { method: 'POST', headers: { Origin: base, Authorization: `Bearer ${token}` }, body: '{}' };
    const first = fetch(`${base}/api/update`, request);
    await startedPromise;
    const overlap = await fetch(`${base}/api/update`, request);
    assert.equal(overlap.status, 409);
    assert.equal(calls, 1);
    release();
    const done = await first;
    assert.equal(done.status, 200);
    const payload = await done.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.summary.models, 999);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(calls, 1);
  } finally {
    release?.();
    await service.close();
  }
});

test('staged manual update leaves the current snapshot intact when a sync step fails', async () => {
  const copy = await mkdtemp(path.join(tmpdir(), 'model-square-test-'));
  try {
    await cp(root, copy, {
      recursive: true,
      filter: (source) => {
        const relative = path.relative(root, source).replaceAll('\\', '/');
        return relative !== 'node_modules' && !relative.startsWith('node_modules/')
          && relative !== '.git' && !relative.startsWith('.git/');
      },
    });
    const tracked = ['page/catalog.js', 'page/prices.js', 'page/currency.js', 'page/rankings.js', 'page/app.bundle.js'];
    const before = new Map();
    for (const relative of tracked) before.set(relative, digest(await readFile(path.join(copy, relative))));
    let calls = 0;
    await assert.rejects(
      updateSnapshot({
        root: copy,
        execPath: 'fake-runtime',
        bunExecutable: 'fake-bun',
        command: async (_command, _args, { cwd }) => {
          calls++;
          if (calls === 1) {
            await writeFile(path.join(cwd, 'page', 'catalog.js'), 'export const CATALOG = [];\n');
            return '';
          }
          throw new Error('upstream unavailable');
        },
      }),
      /upstream unavailable/,
    );
    for (const relative of tracked) {
      assert.equal(digest(await readFile(path.join(copy, relative))), before.get(relative), `${relative} must remain unchanged`);
    }
    const noOp = await updateSnapshot({
      root: copy,
      execPath: 'fake-runtime',
      bunExecutable: 'fake-bun',
      command: async () => '',
    });
    assert.equal(noOp.changes.modelsAdded, 0);
    assert.equal(noOp.changes.modelsRemoved, 0);
    assert.equal(noOp.changes.pricesChanged, 0);
    for (const relative of tracked) {
      assert.equal(digest(await readFile(path.join(copy, relative))), before.get(relative), `${relative} must stay identical`);
    }
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
});
