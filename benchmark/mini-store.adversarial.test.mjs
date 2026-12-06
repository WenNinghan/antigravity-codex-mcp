import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MODULE_PATH = process.env.MINISTORE_MODULE;
if (!MODULE_PATH) {
  throw new Error('MINISTORE_MODULE env var is required');
}
const { MiniStore, ConflictError } = await import(pathToFileURL(MODULE_PATH).href);

const TMP_ROOT = path.join(process.env.CODEX_TEMP_DIR || os.tmpdir(), 'ministore-adversarial-eval');

async function withTmpWal(fn) {
  await fs.mkdir(TMP_ROOT, { recursive: true });
  const dir = await fs.mkdtemp(path.join(TMP_ROOT, 'run-'));
  const walPath = path.join(dir, 'store.wal');
  try {
    await fn(walPath, dir);
  } finally {
    try {
      await fs.chmod(walPath, 0o666);
    } catch {}
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('A1. OCC ABA anomaly: delete-and-recreate at same version must conflict', async () => {
  const s = new MiniStore();
  await s.init();
  await s.set('a', 'v1-orig');
  const tx = s.beginTransaction();
  assert.equal(tx.get('a').value, 'v1-orig');
  tx.set('derived', 'stale');

  await s.delete('a');
  const recreated = await s.set('a', 'v1-new');
  assert.equal(recreated.version, 1);

  await assert.rejects(() => tx.commit(), ConflictError);
  assert.equal(s.get('derived'), null);
});

test('A2. OCC ABA anomaly: expire-and-recreate at same version must conflict', async () => {
  const s = new MiniStore();
  await s.init();
  await s.set('a', 'ephemeral-orig', { ttlMs: 25 });
  const tx = s.beginTransaction();
  assert.equal(tx.get('a').value, 'ephemeral-orig');
  tx.set('derived', 'stale');

  await new Promise((r) => setTimeout(r, 45));
  const reborn = await s.set('a', 'ephemeral-reborn');
  assert.equal(reborn.version, 1);

  await assert.rejects(() => tx.commit(), ConflictError);
  assert.equal(s.get('derived'), null);
});

test('A3. OCC ABA anomaly: absent -> create -> delete on observed missing key must conflict', async () => {
  const s = new MiniStore();
  await s.init();
  const tx = s.beginTransaction();
  assert.equal(tx.get('ghost'), null);
  tx.set('derived', 'stale');

  await s.set('ghost', 1);
  await s.delete('ghost');

  await assert.rejects(() => tx.commit(), ConflictError);
  assert.equal(s.get('derived'), null);
});

test('A4. Read-only WAL with truncated trailing line still initializes and recovers prior records', async () => {
  await withTmpWal(async (walPath) => {
    const s1 = new MiniStore({ walPath });
    await s1.init();
    await s1.set('k1', 'ok1');
    await s1.set('k2', 'ok2');
    await fs.appendFile(walPath, '{"op":"set","key":"broken","val', 'utf8');
    await fs.chmod(walPath, 0o444);

    try {
      const s2 = new MiniStore({ walPath });
      await s2.init();
      assert.deepEqual(s2.get('k1'), { value: 'ok1', version: 1 });
      assert.deepEqual(s2.get('k2'), { value: 'ok2', version: 1 });
      assert.equal(s2.get('broken'), null);
    } finally {
      await fs.chmod(walPath, 0o666);
    }
  });
});
