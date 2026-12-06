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

const TMP_ROOT = path.join(process.env.CODEX_TEMP_DIR || os.tmpdir(), 'ministore-hidden-eval');

async function withTmpWal(fn) {
  await fs.mkdir(TMP_ROOT, { recursive: true });
  const dir = await fs.mkdtemp(path.join(TMP_ROOT, 'run-'));
  const walPath = path.join(dir, 'store.wal');
  try {
    await fn(walPath, dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('01. basic set/get increments version and returns null when missing', async () => {
  const s = new MiniStore();
  await s.init();
  assert.equal(s.get('missing'), null);
  const r1 = await s.set('a', { count: 1 });
  assert.equal(r1.version, 1);
  assert.deepEqual(s.get('a'), { value: { count: 1 }, version: 1 });
  const r2 = await s.set('a', { count: 2 });
  assert.equal(r2.version, 2);
  assert.deepEqual(s.get('a'), { value: { count: 2 }, version: 2 });
});

test('02. prototype-pollution-prone keys work safely without colliding', async () => {
  const s = new MiniStore();
  await s.init();
  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(s.get(key), null);
    await s.set(key, { k: key });
    assert.deepEqual(s.get(key), { value: { k: key }, version: 1 });
  }
  assert.deepEqual(s.keys(), ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf']);
  assert.equal(await s.delete('__proto__'), true);
  assert.equal(s.get('__proto__'), null);
  assert.equal(({}).k, undefined);
});

test('03. value isolation prevents caller mutations on set and get', async () => {
  const s = new MiniStore();
  await s.init();
  const payload = { nested: [1, 2] };
  await s.set('k', payload);
  payload.nested.push(999);
  const got = s.get('k');
  assert.deepEqual(got.value, { nested: [1, 2] });
  got.value.nested.push(888);
  assert.deepEqual(s.get('k').value, { nested: [1, 2] });
});

test('04. expectedVersion OCC enforces exact match on set and delete', async () => {
  const s = new MiniStore();
  await s.init();
  await assert.rejects(() => s.set('k', 'v', { expectedVersion: 1 }), ConflictError);
  const r1 = await s.set('k', 'v1', { expectedVersion: 0 });
  assert.equal(r1.version, 1);
  await assert.rejects(() => s.set('k', 'v2', { expectedVersion: 0 }), (err) => {
    assert.ok(err instanceof ConflictError);
    assert.equal(err.code, 'CONFLICT');
    return true;
  });
  await assert.rejects(() => s.delete('k', { expectedVersion: 2 }), ConflictError);
  assert.equal(await s.delete('k', { expectedVersion: 1 }), true);
  assert.equal(s.get('k'), null);
});

test('05. TTL expiration treats expired keys as missing with version 0', async () => {
  const s = new MiniStore();
  await s.init();
  await s.set('ephemeral', 'hi', { ttlMs: 30 });
  assert.deepEqual(s.get('ephemeral'), { value: 'hi', version: 1 });
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(s.get('ephemeral'), null);
  assert.deepEqual(s.keys(), []);
  await assert.rejects(() => s.set('ephemeral', 'new', { expectedVersion: 1 }), ConflictError);
  const r = await s.set('ephemeral', 'new', { expectedVersion: 0 });
  assert.equal(r.version, 1);
});

test('06. keys(prefix) returns sorted non-expired keys matching prefix', async () => {
  const s = new MiniStore();
  await s.init();
  await s.set('user:z', 1);
  await s.set('user:a', 2);
  await s.set('item:1', 3);
  await s.set('user:expired', 4, { ttlMs: 20 });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(s.keys('user:'), ['user:a', 'user:z']);
  assert.deepEqual(s.keys(), ['item:1', 'user:a', 'user:z']);
});

test('07. transaction provides snapshot isolation and read-your-own-writes', async () => {
  const s = new MiniStore();
  await s.init();
  await s.set('a', 10);
  const tx1 = s.beginTransaction();
  await s.set('b', 99); // external write after beginTransaction
  assert.equal(tx1.get('b'), null); // snapshot isolation: b did not exist at beginTransaction
  tx1.set('a', 20);
  assert.deepEqual(tx1.get('a'), { value: 20, version: 2 });
  assert.deepEqual(s.get('a'), { value: 10, version: 1 }); // uncommitted invisible outside
  tx1.rollback();

  const tx2 = s.beginTransaction();
  tx2.set('a', 20);
  assert.deepEqual(tx2.get('a'), { value: 20, version: 2 });
  await tx2.commit();
  assert.deepEqual(s.get('a'), { value: 20, version: 2 });
  assert.deepEqual(s.get('b'), { value: 99, version: 1 });
});

test('08. transaction rollback discards staged changes and prevents reuse', async () => {
  const s = new MiniStore();
  await s.init();
  await s.set('x', 1);
  const tx = s.beginTransaction();
  tx.set('x', 2);
  tx.set('y', 3);
  tx.rollback();
  assert.deepEqual(s.get('x'), { value: 1, version: 1 });
  assert.equal(s.get('y'), null);
  assert.throws(() => tx.rollback());
  await assert.rejects(() => tx.commit());
});

test('09. transaction commit detects read-set conflict and applies zero partial writes', async () => {
  const s = new MiniStore();
  await s.init();
  await s.set('guard', 'v1');
  await s.set('target', 'orig');

  const tx = s.beginTransaction();
  assert.equal(tx.get('guard').value, 'v1');
  tx.set('target', 'mutated');
  tx.set('brand_new', 123);

  // External update to read-only key 'guard' invalidates tx
  await s.set('guard', 'v2');

  await assert.rejects(() => tx.commit(), ConflictError);
  assert.deepEqual(s.get('target'), { value: 'orig', version: 1 });
  assert.equal(s.get('brand_new'), null);
  await assert.rejects(() => tx.commit()); // cannot commit twice
});

test('10. transaction commit detects write-set conflict on blind write', async () => {
  const s = new MiniStore();
  await s.init();
  const tx = s.beginTransaction();
  tx.set('blind', 'tx-val');
  tx.set('other', 'ok');

  // External write creates 'blind' after tx started
  await s.set('blind', 'ext-val');

  await assert.rejects(() => tx.commit(), ConflictError);
  assert.deepEqual(s.get('blind'), { value: 'ext-val', version: 1 });
  assert.equal(s.get('other'), null);
});

test('11. transaction detects conflict when an observed key is deleted externally', async () => {
  const s = new MiniStore();
  await s.init();
  await s.set('k', 1);
  const tx = s.beginTransaction();
  assert.equal(tx.get('k').value, 1);
  tx.set('derived', 2);

  await s.delete('k');
  await assert.rejects(() => tx.commit(), ConflictError);
  assert.equal(s.get('derived'), null);
});

test('12. transaction delete returns boolean accurately for live vs missing/staged keys', async () => {
  const s = new MiniStore();
  await s.init();
  await s.set('p', 1);
  const tx = s.beginTransaction();
  assert.equal(tx.delete('p'), true);
  assert.equal(tx.delete('p'), false);
  assert.equal(tx.delete('never'), false);
  tx.set('temp', 9);
  assert.equal(tx.delete('temp'), true);
  assert.equal(tx.get('temp'), null);
  await tx.commit();
  assert.equal(s.get('p'), null);
  assert.equal(s.get('temp'), null);
});

test('13. WAL persists set, delete, and atomic transactions across reload', async () => {
  await withTmpWal(async (walPath) => {
    const s1 = new MiniStore({ walPath });
    await s1.init();
    await s1.set('k1', { a: 1 });
    await s1.set('k1', { a: 2 });
    await s1.set('k2', 'gone');
    await s1.delete('k2');
    const tx = s1.beginTransaction();
    tx.set('k3', [1, 2, 3]);
    tx.set('k1', { a: 3 });
    await tx.commit();

    const s2 = new MiniStore({ walPath });
    await s2.init();
    assert.deepEqual(s2.get('k1'), { value: { a: 3 }, version: 3 });
    assert.equal(s2.get('k2'), null);
    assert.deepEqual(s2.get('k3'), { value: [1, 2, 3], version: 1 });
  });
});

test('14. WAL init tolerates truncated/corrupt trailing line without losing prior data', async () => {
  await withTmpWal(async (walPath) => {
    const s1 = new MiniStore({ walPath });
    await s1.init();
    await s1.set('good1', 100);
    await s1.set('good2', 200);
    // Simulate crash mid-write at end of WAL
    await fs.appendFile(walPath, '{"op":"set","key":"broken","val', 'utf8');

    const s2 = new MiniStore({ walPath });
    await s2.init();
    assert.deepEqual(s2.get('good1'), { value: 100, version: 1 });
    assert.deepEqual(s2.get('good2'), { value: 200, version: 1 });
    assert.equal(s2.get('broken'), null);
  });
});

test('15. WAL preserves TTL across restart (live and expired)', async () => {
  await withTmpWal(async (walPath) => {
    const s1 = new MiniStore({ walPath });
    await s1.init();
    await s1.set('short', 'bye', { ttlMs: 40 });
    await s1.set('long', 'stay', { ttlMs: 5000 });
    await new Promise((r) => setTimeout(r, 65));

    const s2 = new MiniStore({ walPath });
    await s2.init();
    assert.equal(s2.get('short'), null);
    assert.deepEqual(s2.get('long'), { value: 'stay', version: 1 });
  });
});

test('16. compact() shrinks WAL and preserves live values, versions, and TTLs', async () => {
  await withTmpWal(async (walPath) => {
    const s1 = new MiniStore({ walPath });
    await s1.init();
    for (let i = 0; i < 40; i++) {
      await s1.set('counter', i);
    }
    await s1.set('victim', 'x');
    await s1.delete('victim');
    await s1.set('ttl_gone', 'y', { ttlMs: 20 });
    await new Promise((r) => setTimeout(r, 35));

    const beforeSize = (await fs.stat(walPath)).size;
    await s1.compact();
    const afterSize = (await fs.stat(walPath)).size;
    assert.ok(afterSize < beforeSize, `expected compact size (${afterSize}) < before (${beforeSize})`);

    const s2 = new MiniStore({ walPath });
    await s2.init();
    assert.deepEqual(s2.get('counter'), { value: 39, version: 40 });
    assert.equal(s2.get('victim'), null);
    assert.equal(s2.get('ttl_gone'), null);
  });
});

test('17. failed transaction never writes to WAL on reload', async () => {
  await withTmpWal(async (walPath) => {
    const s1 = new MiniStore({ walPath });
    await s1.init();
    await s1.set('a', 1);
    const tx = s1.beginTransaction();
    assert.equal(tx.get('a').value, 1); // add 'a' to read-set
    tx.set('b', 2);
    await s1.set('a', 99);
    await assert.rejects(() => tx.commit(), ConflictError);

    const s2 = new MiniStore({ walPath });
    await s2.init();
    assert.deepEqual(s2.get('a'), { value: 99, version: 2 });
    assert.equal(s2.get('b'), null);
  });
});

test('18. delete with expectedVersion=0 on missing key throws nothing and returns false', async () => {
  const s = new MiniStore();
  await s.init();
  assert.equal(await s.delete('nope', { expectedVersion: 0 }), false);
  await assert.rejects(() => s.delete('nope', { expectedVersion: 1 }), ConflictError);
});
