import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const GENERATED_FILES = [
  'page/catalog.js',
  'page/prices.js',
  'page/currency.js',
  'page/rankings.js',
  'page/app.bundle.js',
  'README.md',
];

function isSkippedCopy(root, source) {
  const relative = path.relative(root, source).replaceAll('\\', '/');
  return relative === 'node_modules'
    || relative.startsWith('node_modules/')
    || relative === '.git'
    || relative.startsWith('.git/');
}

async function readState(directory) {
  const nonce = randomUUID();
  const load = async (name) => import(`${pathToFileURL(path.join(directory, 'page', name)).href}?v=${nonce}`);
  const [catalogModule, pricesModule, currencyModule, rankingsModule] = await Promise.all([
    load('catalog.js'),
    load('prices.js'),
    load('currency.js'),
    load('rankings.js'),
  ]);
  const catalog = catalogModule.CATALOG;
  const prices = pricesModule.PRICES;
  const currency = currencyModule.USD_CNY;
  const rankings = rankingsModule.RANKINGS;
  if (!Array.isArray(catalog) || catalog.length < 300) throw new Error(`模型数量异常：${catalog?.length ?? 0}`);
  if (new Set(catalog.map((model) => model?.id)).size !== catalog.length || catalog.some((model) => !model?.id)) {
    throw new Error('模型目录存在缺失或重复的 ID。');
  }
  const priceEntries = Object.entries(prices ?? {});
  if (priceEntries.length < 300) throw new Error(`价格数量异常：${priceEntries.length}`);
  if (!Number.isFinite(Number(currency?.rate)) || Number(currency.rate) < 3 || Number(currency.rate) > 15 || !currency?.asOf) {
    throw new Error('人民币汇率快照异常。');
  }
  const intelligence = rankings?.tasks?.intelligence?.models;
  const frontend = rankings?.tasks?.frontend?.models;
  if (!Array.isArray(intelligence) || !intelligence.length || !Array.isArray(frontend) || !frontend.length) {
    throw new Error('榜单快照为空。');
  }
  return {
    modelIds: new Set(catalog.map((model) => model.id)),
    prices: new Map(priceEntries),
    summary: {
      snapshotDate: catalogModule.SNAPSHOT?.fetched ?? null,
      models: catalog.length,
      prices: priceEntries.length,
      currencyRate: Number(currency.rate),
      currencyAsOf: currency.asOf,
      intelligence: intelligence.length,
      frontend: frontend.length,
      rankingsAsOf: rankings.asOf ?? null,
    },
  };
}

function summarize(before, after) {
  const added = [...after.modelIds].filter((id) => !before.modelIds.has(id));
  const removed = [...before.modelIds].filter((id) => !after.modelIds.has(id));
  let pricesAdded = 0;
  let pricesRemoved = 0;
  let pricesChanged = 0;
  for (const [id, price] of after.prices) {
    if (!before.prices.has(id)) pricesAdded++;
    else if (JSON.stringify(before.prices.get(id)) !== JSON.stringify(price)) pricesChanged++;
  }
  for (const id of before.prices.keys()) if (!after.prices.has(id)) pricesRemoved++;
  return {
    ...after.summary,
    changes: {
      modelsAdded: added.length,
      modelsRemoved: removed.length,
      pricesAdded,
      pricesRemoved,
      pricesChanged,
    },
  };
}

export function runCommand(command, args, { cwd, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const collect = (chunk) => {
      output = `${output}${chunk.toString('utf8')}`;
      if (output.length > 131_072) output = output.slice(-131_072);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${path.basename(args[0] || command)} 超时（${Math.round(timeoutMs / 1000)} 秒）。`));
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output.trim());
      else reject(new Error(output.trim().split(/\r?\n/).slice(-8).join('\n') || `${path.basename(args[0] || command)} 退出码 ${code}`));
    });
  });
}

async function replaceFile(destination, data) {
  const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${randomUUID()}.tmp`);
  await writeFile(temporary, data);
  try {
    await rename(temporary, destination);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function publish(stage, root) {
  const next = new Map();
  const previous = new Map();
  for (const relative of GENERATED_FILES) {
    const destination = path.join(root, relative);
    next.set(relative, await readFile(path.join(stage, relative)));
    try {
      previous.set(relative, await readFile(destination));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      previous.set(relative, null);
    }
  }
  const written = [];
  try {
    for (const [relative, data] of next) {
      await replaceFile(path.join(root, relative), data);
      written.push(relative);
    }
  } catch (error) {
    for (const relative of written) {
      const original = previous.get(relative);
      const destination = path.join(root, relative);
      if (original == null) await unlink(destination).catch(() => {});
      else await replaceFile(destination, original).catch(() => {});
    }
    throw error;
  }
}

export async function updateSnapshot({
  root,
  execPath = process.execPath,
  bunExecutable = typeof globalThis.Bun === 'undefined' ? (process.env.BUN_BINARY || 'bun') : process.execPath,
  command = runCommand,
}) {
  const stage = await mkdtemp(path.join(tmpdir(), 'magpie-model-square-'));
  try {
    const before = await readState(root);
    await cp(root, stage, { recursive: true, filter: (source) => !isSkippedCopy(root, source) });
    await command(execPath, [path.join(stage, 'scripts', 'sync.mjs')], { cwd: stage });
    await command(execPath, [path.join(stage, 'scripts', 'sync-rankings.mjs')], { cwd: stage });
    await command(bunExecutable, [path.join(stage, 'scripts', 'build.mjs')], { cwd: stage });
    const bundle = await readFile(path.join(stage, 'page', 'app.bundle.js'), 'utf8');
    if (!bundle.includes('// Sources SHA256: ')) throw new Error('页面构建产物缺少校验标记。');
    const after = await readState(stage);
    await publish(stage, root);
    return summarize(before, after);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
