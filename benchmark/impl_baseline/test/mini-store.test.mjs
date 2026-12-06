import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConflictError, MiniStore } from '../src/mini-store.mjs';

const TEST_ROOT = join(process.env.CODEX_TEMP_DIR || os.tmpdir(), 'ministore-baseline-self');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let caseCounter = 0;
async function makeWalPath(name) {
  caseCounter += 1;
  const dir = join(TEST_ROOT, `${caseCounter}-${name}`);
  await mkdir(dir, { recursive: true });
  return join(dir, 'store.wal');
}

test.before(async () => {
  await rm(TEST_ROOT, { recursive: true, force: true });
  await mkdir(TEST_ROOT, { recursive: true });
});

test.after(async () => {
  await rm(TEST_ROOT, { recursive: true, force: true });
});

test('ConflictError properties', () => {
  const err = new ConflictError('boom');
  assert.ok(err instanceof Error);
  assert.ok(err instanceof ConflictError);
  assert.equal(err.name, 'ConflictError');
  assert.equal(err.code, 'CONFLICT');
  assert.equal(err.message, 'boom');
});

test('in-memory CRUD, versions, keys sorting, and compact no-op', async () => {
  const store = new MiniStore();
  await store.init();
  await store.init(); // idempotent

  assert.equal(store.get('missing'), null);
  assert.deepEqual(store.keys(), []);
  assert.equal(await store.delete('missing'), false);

  const r1 = await store.set('b', { n: 1 });
  assert.deepEqual(r1, { value: { n: 1 }, version: 1 });

  const r2 = await store.set('a', 'hello');
  assert.deepEqual(r2, { value: 'hello', version: 1 });

  await store.set('aa', [1, 2]);
  await store.set('b', { n: 2 });
  assert.deepEqual(store.get('b'), { value: { n: 2 }, version: 2 });

  assert.deepEqual(store.keys(), ['a', 'aa', 'b']);
  assert.deepEqual(store.keys('a'), ['a', 'aa']);

  assert.equal(await store.delete('a'), true);
  assert.equal(await store.delete('a'), false);
  assert.equal(store.get('a'), null);

  await store.set('a', 'reborn');
  assert.deepEqual(store.get('a'), { value: 'reborn', version: 1 });

  await store.compact();
  assert.deepEqual(store.keys(), ['a', 'aa', 'b']);
});

test('key safety with prototype-sensitive keys across memory, tx, WAL, and compact', async () => {
  const walPath = await makeWalPath('key-safety');
  const store = new MiniStore({ walPath });
  await store.init();

  const weirdKeys = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', ''];
  for (const k of weirdKeys) {
    await store.set(k, { keyName: k, __proto__: { hacked: false } });
  }

  assert.equal(({}).polluted, undefined);
  assert.equal(({}).hacked, undefined);

  for (const k of weirdKeys) {
    const got = store.get(k);
    assert.equal(got.version, 1);
    assert.equal(got.value.keyName, k);
  }

  const tx = store.beginTransaction();
  assert.equal(tx.get('__proto__').value.keyName, '__proto__');
  tx.set('constructor', { updated: true });
  assert.equal(tx.get('constructor').version, 2);
  await tx.commit();

  await store.compact();

  const reloaded = new MiniStore({ walPath });
  await reloaded.init();
  assert.equal(reloaded.get('__proto__').value.keyName, '__proto__');
  assert.deepEqual(reloaded.get('constructor'), { value: { updated: true }, version: 2 });
  assert.equal(reloaded.keys().length, weirdKeys.length);
  assert.equal(({}).polluted, undefined);
});

test('value isolation via cloning on set, get, and transactions', async () => {
  const store = new MiniStore();
  await store.init();

  const input = { nested: { list: [1, 2] } };
  const setRes = await store.set('obj', input);
  input.nested.list.push(3);
  setRes.value.nested.list.push(4);

  const got1 = store.get('obj');
  assert.deepEqual(got1.value, { nested: { list: [1, 2] } });
  got1.value.nested.list.push(99);

  const got2 = store.get('obj');
  assert.deepEqual(got2.value, { nested: { list: [1, 2] } });

  const tx = store.beginTransaction();
  const txInput = { a: [10] };
  tx.set('txObj', txInput);
  txInput.a.push(20);
  const txGot = tx.get('txObj');
  assert.deepEqual(txGot.value, { a: [10] });
  txGot.value.a.push(30);
  assert.deepEqual(tx.get('txObj').value, { a: [10] });
  await tx.commit();
  assert.deepEqual(store.get('txObj').value, { a: [10] });
});

test('expectedVersion OCC on set and delete', async () => {
  const walPath = await makeWalPath('occ-set-del');
  const store = new MiniStore({ walPath });
  await store.init();

  await assert.rejects(
    () => store.set('k', 'v', { expectedVersion: 1 }),
    (err) => err instanceof ConflictError && err.code === 'CONFLICT'
  );
  assert.equal(store.get('k'), null);

  await store.set('k', 'v1', { expectedVersion: 0 });
  assert.deepEqual(store.get('k'), { value: 'v1', version: 1 });

  await assert.rejects(
    () => store.set('k', 'v2', { expectedVersion: 0 }),
    ConflictError
  );
  await assert.rejects(
    () => store.delete('k', { expectedVersion: 0 }),
    ConflictError
  );
  assert.deepEqual(store.get('k'), { value: 'v1', version: 1 });

  await store.set('k', 'v2', { expectedVersion: 1 });
  assert.equal(await store.delete('k', { expectedVersion: 2 }), true);
  assert.equal(await store.delete('missing', { expectedVersion: 0 }), false);
  await assert.rejects(
    () => store.delete('missing', { expectedVersion: 1 }),
    ConflictError
  );

  // Verify WAL didn't get polluted by rejected writes
  const reloaded = new MiniStore({ walPath });
  await reloaded.init();
  assert.equal(reloaded.get('k'), null);
});

test('TTL expiration in memory, version reset, keys(), and WAL replay', async () => {
  const walPath = await makeWalPath('ttl');
  const store = new MiniStore({ walPath });
  await store.init();

  await store.set('ephemeral', 'temp', { ttlMs: 40 });
  await store.set('forever0', 'keep0', { ttlMs: 0 });
  await store.set('foreverUndef', 'keepUndef');

  assert.equal(store.get('ephemeral').value, 'temp');
  assert.deepEqual(store.keys(), ['ephemeral', 'forever0', 'foreverUndef']);

  await sleep(70);

  assert.equal(store.get('ephemeral'), null);
  assert.deepEqual(store.keys(), ['forever0', 'foreverUndef']);
  assert.equal(await store.delete('ephemeral'), false);
  await assert.rejects(
    () => store.set('ephemeral', 'x', { expectedVersion: 1 }),
    ConflictError
  );
  await store.set('ephemeral', 'reborn', { expectedVersion: 0 });
  assert.deepEqual(store.get('ephemeral'), { value: 'reborn', version: 1 });

  // Also test TTL surviving WAL replay
  await store.set('shortReplay', 'val', { ttlMs: 40 });
  const r1 = new MiniStore({ walPath });
  await r1.init();
  assert.equal(r1.get('shortReplay')?.value, 'val');
  await sleep(70);
  const r2 = new MiniStore({ walPath });
  await r2.init();
  assert.equal(r2.get('shortReplay'), null);
  assert.equal(r2.get('forever0')?.value, 'keep0');
  assert.equal(r2.get('foreverUndef')?.value, 'keepUndef');
});

test('WAL parent directory auto-creation and crash tolerance on truncated final line', async () => {
  const walPath = join(TEST_ROOT, 'nested', 'deep', 'dir', 'crash.wal');
  const store = new MiniStore({ walPath });
  await store.init();

  await store.set('a', 1);
  await store.set('b', 2);

  // Simulate crash mid-write (partial JSON without trailing newline)
  await appendFile(walPath, '{"op":"set","key":"c","val', 'utf8');

  const recovered = new MiniStore({ walPath });
  await recovered.init();
  assert.deepEqual(recovered.get('a'), { value: 1, version: 1 });
  assert.deepEqual(recovered.get('b'), { value: 2, version: 1 });
  assert.equal(recovered.get('c'), null);

  // Subsequent writes after crash recovery must survive another init()
  await recovered.set('d', 4);
  const recoveredAgain = new MiniStore({ walPath });
  await recoveredAgain.init();
  assert.deepEqual(recoveredAgain.get('a'), { value: 1, version: 1 });
  assert.deepEqual(recoveredAgain.get('d'), { value: 4, version: 1 });

  // Simulate corrupt line with trailing newline as final line
  await appendFile(walPath, '{not-valid-json\n', 'utf8');
  const recovered2 = new MiniStore({ walPath });
  await recovered2.init();
  assert.deepEqual(recovered2.get('d'), { value: 4, version: 1 });

  // Corrupt line in the middle should throw
  await writeFile(
    walPath,
    '{"op":"set","key":"x","value":1,"version":1,"expiresAt":null}\n{bad-middle\n{"op":"set","key":"y","value":2,"version":1,"expiresAt":null}\n',
    'utf8'
  );
  const badStore = new MiniStore({ walPath });
  await assert.rejects(() => badStore.init());
});

test('transactions: snapshot isolation, read-your-own-writes, TTL, rollback, closed guards', async () => {
  const walPath = await makeWalPath('tx-basic');
  const store = new MiniStore({ walPath });
  await store.init();

  await store.set('a', 10);
  await store.set('b', 20);
  await store.set('c', 30);

  const tx = store.beginTransaction();

  // External writes after beginTransaction() must NOT leak into tx snapshot
  await store.set('c', 300);
  await store.set('d', 400);

  assert.deepEqual(tx.get('a'), { value: 10, version: 1 });
  assert.deepEqual(tx.get('c'), { value: 30, version: 1 });
  assert.equal(tx.get('d'), null);

  tx.set('a', 11);
  assert.deepEqual(tx.get('a'), { value: 11, version: 2 });

  assert.equal(tx.delete('b'), true);
  assert.equal(tx.delete('b'), false);
  assert.equal(tx.get('b'), null);

  tx.set('temp', 'soon-gone', { ttlMs: 30 });
  assert.deepEqual(tx.get('temp'), { value: 'soon-gone', version: 1 });
  await sleep(50);
  assert.equal(tx.get('temp'), null);
  assert.equal(tx.delete('temp'), false);

  tx.rollback();
  assert.throws(() => tx.rollback());
  await assert.rejects(() => tx.commit());
  assert.throws(() => tx.get('a'));
  assert.throws(() => tx.set('a', 1));
  assert.throws(() => tx.delete('a'));

  // Rollback changed nothing
  assert.deepEqual(store.get('a'), { value: 10, version: 1 });
  assert.deepEqual(store.get('b'), { value: 20, version: 1 });
  assert.deepEqual(store.get('c'), { value: 300, version: 2 });
});

test('transactions: OCC conflict detection on read-set and write-set, and atomic commit', async () => {
  const walPath = await makeWalPath('tx-occ');
  const store = new MiniStore({ walPath });
  await store.init();

  await store.set('acct1', 100);
  await store.set('acct2', 100);
  await store.set('rate', 2);

  // Conflict on read-only key ('rate')
  const tx1 = store.beginTransaction();
  const rate = tx1.get('rate').value;
  tx1.set('acct1', 100 + rate);
  await store.set('rate', 3); // external write to read-set key
  await assert.rejects(() => tx1.commit(), ConflictError);
  await assert.rejects(() => tx1.commit()); // closed after commit attempt
  assert.deepEqual(store.get('acct1'), { value: 100, version: 1 });

  // Conflict on write-set key (even without tx.get)
  const tx2 = store.beginTransaction();
  tx2.set('acct2', 200);
  tx2.set('fresh', 'should-not-commit');
  await store.set('acct2', 150);
  await assert.rejects(() => tx2.commit(), ConflictError);
  assert.deepEqual(store.get('acct2'), { value: 150, version: 2 });
  assert.equal(store.get('fresh'), null);

  // Conflict when missing key observed by tx.get gets created externally
  const tx3 = store.beginTransaction();
  assert.equal(tx3.get('newKey'), null);
  tx3.set('other', 1);
  await store.set('newKey', 'created');
  await assert.rejects(() => tx3.commit(), ConflictError);
  assert.equal(store.get('other'), null);

  // Successful atomic commit
  const tx4 = store.beginTransaction();
  const a1 = tx4.get('acct1').value;
  const a2 = tx4.get('acct2').value;
  tx4.set('acct1', a1 - 25);
  tx4.set('acct2', a2 + 25);
  tx4.delete('rate');
  const commitRes = await tx4.commit();
  assert.deepEqual(commitRes, { committed: true, operations: 3 });

  const reloaded = new MiniStore({ walPath });
  await reloaded.init();
  assert.deepEqual(reloaded.get('acct1'), { value: 75, version: 2 });
  assert.deepEqual(reloaded.get('acct2'), { value: 175, version: 3 });
  assert.equal(reloaded.get('rate'), null);
});

test('WAL compaction removes history, deletes, and expired entries while preserving versions and TTLs', async () => {
  const walPath = await makeWalPath('compact');
  const store = new MiniStore({ walPath });
  await store.init();

  await store.set('a', 1);
  await store.set('a', 2);
  await store.set('a', 3);
  await store.set('deleted', 'gone');
  await store.delete('deleted');
  await store.set('expired', 'bye', { ttlMs: 30 });
  await store.set('ttlKeep', 'stay', { ttlMs: 5000 });

  await sleep(60);

  const beforeLines = (await readFile(walPath, 'utf8')).trim().split('\n');
  assert.ok(beforeLines.length > 2);

  await store.compact();

  const afterText = await readFile(walPath, 'utf8');
  const afterLines = afterText.trim().split('\n');
  assert.equal(afterLines.length, 2); // only 'a' and 'ttlKeep'

  const reloaded = new MiniStore({ walPath });
  await reloaded.init();
  assert.deepEqual(reloaded.get('a'), { value: 3, version: 3 });
  assert.deepEqual(reloaded.get('ttlKeep'), { value: 'stay', version: 1 });
  assert.equal(reloaded.get('deleted'), null);
  assert.equal(reloaded.get('expired'), null);
  assert.deepEqual(reloaded.keys(), ['a', 'ttlKeep']);
});

test('concurrent async operations serialize cleanly', async () => {
  const walPath = await makeWalPath('concurrent');
  const store = new MiniStore({ walPath });
  await store.init();

  const results = await Promise.allSettled([
    store.set('race', 'first', { expectedVersion: 0 }),
    store.set('race', 'second', { expectedVersion: 0 })
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof ConflictError);

  await Promise.all([
    store.set('k1', 1),
    store.compact(),
    store.set('k2', 2)
  ]);

  const reloaded = new MiniStore({ walPath });
  await reloaded.init();
  assert.deepEqual(reloaded.get('k1'), { value: 1, version: 1 });
  assert.deepEqual(reloaded.get('k2'), { value: 2, version: 1 });
});
