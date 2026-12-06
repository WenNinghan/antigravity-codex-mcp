import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { ConflictError, MiniStore } from '../src/mini-store.mjs';

const root = join(process.env.CODEX_TEMP_DIR || os.tmpdir(), 'ministore-orch-self');
mkdirSync(root, { recursive: true });
const run = mkdtempSync(join(root, 'run-'));
after(() => rmSync(run, { recursive: true, force: true }));
const wal = name => join(run, name, 'store.wal');
const contents = path => readFileSync(path, 'utf8');
async function reopen(path) {
  const store = new MiniStore({ walPath: path });
  await store.init();
  return store;
}
function conflict(error) {
  assert.ok(error instanceof ConflictError);
  assert.equal(error.name, 'ConflictError');
  assert.equal(error.code, 'CONFLICT');
  return true;
}
function clock(t) {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  return delta => { now += delta; };
}

test('arbitrary string keys, prefix order and JSON isolation', async () => {
  const s = new MiniStore();
  await s.init();
  const value = JSON.parse('{"__proto__":{"x":[1]}}');
  const keys = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', '', 'A', 'a', 'a\n'];
  for (const key of keys) {
    const result = await s.set(key, value);
    result.value.__proto__.x.push(2);
  }
  value.__proto__.x.pop();
  await s.init();
  await s.compact();
  assert.deepEqual(s.keys(), keys.slice().sort());
  assert.deepEqual(s.keys('a'), ['a', 'a\n']);
  for (const key of keys) {
    s.get(key).value.__proto__.x.push(3);
    assert.deepEqual(s.get(key).value.__proto__.x, [1]);
  }
});

test('version guards, failed and absent deletes leave WAL unchanged', async () => {
  const path = wal('guards');
  const s = await reopen(path);
  await s.set('k', null, { expectedVersion: 0 });
  assert.deepEqual(await s.set('k', false, { expectedVersion: 1 }), { value: false, version: 2 });
  const before = contents(path);
  await assert.rejects(s.set('k', 'bad', { expectedVersion: 1 }), conflict);
  await assert.rejects(s.delete('k', { expectedVersion: 0 }), conflict);
  await assert.rejects(s.delete('missing', { expectedVersion: 1 }), conflict);
  assert.equal(await s.delete('missing', { expectedVersion: 0 }), false);
  assert.equal(contents(path), before);
  assert.equal(await s.delete('k', { expectedVersion: 2 }), true);
  assert.equal((await reopen(path)).get('k'), null);
  assert.equal((await s.set('k', 1)).version, 1);
});

test('TTL boundary, expiration conflicts and version reset', async t => {
  const advance = clock(t);
  const s = new MiniStore();
  await s.set('temporary', 1, { ttlMs: 10 });
  await s.set('permanent', 2, { ttlMs: 0 });
  advance(9);
  const tx = s.beginTransaction();
  assert.equal(s.get('temporary').version, 1);
  advance(1);
  assert.equal(s.get('temporary'), null);
  assert.deepEqual(s.keys(), ['permanent']);
  assert.equal(tx.get('temporary').version, 1);
  await assert.rejects(tx.commit(), conflict);
  await assert.rejects(s.set('temporary', 2, { expectedVersion: 1 }), conflict);
  assert.equal(await s.delete('temporary', { expectedVersion: 0 }), false);
  assert.equal((await s.set('temporary', 3, { expectedVersion: 0 })).version, 1);
});

test('snapshot reads, staged edits, provisional versions and rollback', async () => {
  const s = new MiniStore();
  await s.set('k', { a: [1] });
  const tx = s.beginTransaction();
  await s.set('k', 2);
  await s.set('new', 3);
  tx.get('k').value.a.pop();
  assert.deepEqual(tx.get('k'), { value: { a: [1] }, version: 1 });
  assert.equal(tx.get('new'), null);
  assert.equal(tx.delete('k'), true);
  assert.equal(tx.delete('k'), false);
  assert.equal(tx.get('k'), null);
  const v = [4];
  tx.set('k', v);
  v.pop();
  tx.get('k').value.pop();
  assert.deepEqual(tx.get('k'), { value: [4], version: 2 });
  tx.rollback();
  assert.throws(() => tx.rollback());
  await assert.rejects(tx.commit());
  assert.equal(s.get('k').value, 2);
});

test('single-record transaction replay and staged TTL', async t => {
  const advance = clock(t);
  const path = wal('batch');
  const s = await reopen(path);
  await s.set('dead', true);
  const before = contents(path);
  const tx = s.beginTransaction();
  tx.set('__proto__', 1);
  tx.set('__proto__', 2);
  tx.set('short', 1, { ttlMs: 2 });
  tx.delete('dead');
  advance(2);
  assert.equal(tx.get('short'), null);
  assert.deepEqual(s.keys(), ['dead']);
  assert.equal(contents(path), before);
  assert.deepEqual(await tx.commit(), { committed: true, operations: 3 });
  assert.throws(() => tx.rollback());
  await assert.rejects(tx.commit());
  assert.equal(contents(path).slice(before.length).trimEnd().split('\n').length, 1);
  const recovered = await reopen(path);
  assert.deepEqual(recovered.keys(), ['__proto__']);
  assert.deepEqual(recovered.get('__proto__'), { value: 2, version: 1 });
});

test('OCC validates read and blind-write sets before publishing anything', async () => {
  for (const kind of ['read', 'write', 'delete']) {
    const path = wal('occ-' + kind);
    const s = await reopen(path);
    const tx = s.beginTransaction();
    tx.set('first', 1);
    if (kind === 'read') tx.get('race');
    if (kind === 'write') tx.set('race', 2);
    if (kind === 'delete') assert.equal(tx.delete('race'), false);
    await s.set('race', 3);
    const before = contents(path);
    await assert.rejects(tx.commit(), conflict);
    assert.equal(contents(path), before);
    assert.deepEqual(s.keys(), ['race']);
    assert.throws(() => tx.rollback());
  }
});

test('competing conditional commits have one winner', async () => {
  const path = wal('compete');
  const s = await reopen(path);
  const a = s.beginTransaction();
  const b = s.beginTransaction();
  a.set('k', 'a');
  b.set('k', 'b');
  const results = await Promise.allSettled([a.commit(), b.commit(), s.set('k', 'c', { expectedVersion: 0 })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  results.filter(r => r.status === 'rejected').forEach(r => conflict(r.reason));
  assert.deepEqual((await reopen(path)).get('k'), s.get('k'));
});

test('truncated tail recovery survives another append and restart', async () => {
  const path = wal('torn');
  const s = await reopen(path);
  await s.set('雪', '🌲');
  appendFileSync(path, '{"part":');
  const recovered = await reopen(path);
  await recovered.init();
  await recovered.set('next', 2);
  assert.deepEqual((await reopen(path)).keys(), ['next', '雪']);
  writeFileSync(path, contents(path).trimEnd());
  await (await reopen(path)).delete('next');
  assert.deepEqual((await reopen(path)).keys(), ['雪']);
});

test('interior corruption fails recovery without changing the log', async () => {
  const path = wal('interior');
  const s = await reopen(path);
  await s.set('k', 1);
  const damaged = contents(path) + '{broken\n' + contents(path);
  writeFileSync(path, damaged);
  await assert.rejects(reopen(path), SyntaxError);
  assert.equal(contents(path), damaged);
});

test('compaction removes history and preserves versions and absolute TTL', async t => {
  const advance = clock(t);
  const path = wal('compact');
  const s = await reopen(path);
  await s.set('k', 'old-overwrite');
  await s.set('k', { current: 1 }, { ttlMs: 20 });
  await s.set('removed', 1);
  await s.delete('removed');
  await s.set('expired', 1, { ttlMs: 3 });
  advance(7);
  await s.compact();
  assert.doesNotMatch(contents(path), /old-overwrite|removed|expired/);
  const recovered = await reopen(path);
  assert.deepEqual(recovered.keys(), ['k']);
  assert.deepEqual(recovered.get('k'), { value: { current: 1 }, version: 2 });
  advance(13);
  assert.equal(recovered.get('k'), null);
  await recovered.compact();
  assert.deepEqual((await reopen(path)).keys(), []);
});

test('failed WAL write publishes zero changes', async () => {
  const parent = join(run, 'blocked');
  const path = join(parent, 'store.wal');
  const s = await reopen(path);
  mkdirSync(parent);
  // A regular file in place of an intermediate directory prevents appending.
  const blocker = join(parent, 'blocker');
  const blocked = new MiniStore({ walPath: join(blocker, 'store.wal') });
  await blocked.init();
  const tx = blocked.beginTransaction();
  tx.set('a', 1);
  tx.set('b', 2);
  writeFileSync(blocker, '');
  await assert.rejects(tx.commit());
  assert.deepEqual(blocked.keys(), []);
  assert.equal(existsSync(path), false);
  assert.deepEqual(s.keys(), []);
});

for (const change of ['delete', 'expire']) {
  test(`OCC rejects ${change}-and-recreate at the same version`, async t => {
    const advance = clock(t);
    const path = wal('aba-' + change);
    const s = await reopen(path);
    await s.set('k', 'same', { ttlMs: 5 });
    const tx = s.beginTransaction();
    tx.set('side', 1);
    if (change === 'delete') tx.get('k');
    else tx.delete('k'); // Blind writes require the same protection.
    if (change === 'delete') await s.delete('k');
    else advance(5);
    assert.equal((await s.set('k', 'same')).version, 1);
    const before = contents(path);
    await assert.rejects(tx.commit(), conflict);
    assert.equal(contents(path), before);
    assert.deepEqual(s.keys(), ['k']);
    assert.deepEqual(s.get('k'), { value: 'same', version: 1 });
  });
}

test('OCC detects a missing key created and removed during a transaction', async () => {
  const s = new MiniStore();
  const tx = s.beginTransaction();
  assert.equal(tx.get('k'), null);
  tx.set('side', 1);
  await s.set('k', 1);
  await s.delete('k');
  await assert.rejects(tx.commit(), conflict);
  assert.deepEqual(s.keys(), []);
});

// Refresh named ESM exports so filesystem failures reach the library on every OS.
function mockFs(t, name, replacement) {
  const mock = t.mock.method(fs, name, replacement);
  syncBuiltinESMExports();
  return () => {
    mock.mock.restore();
    syncBuiltinESMExports();
  };
}

test('a pending transaction repairs a torn append before committing', async t => {
  const path = wal('tx-torn');
  const s = await reopen(path);
  await s.set('雪', '🌲');
  const tx = s.beginTransaction();
  tx.get('雪');
  tx.set('next', 2);
  const append = fs.appendFileSync;
  const restore = mockFs(t, 'appendFileSync', (file, record) => {
    append(file, record.slice(0, 5));
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  try {
    await assert.rejects(s.set('lost', 1), { code: 'ENOSPC' });
    assert.ok(contents(path).endsWith('[["lo'));
  } finally {
    restore();
  }
  assert.deepEqual(await tx.commit(), { committed: true, operations: 1 });
  const recovered = await reopen(path);
  assert.deepEqual(recovered.keys(), ['next', '雪']);
  assert.deepEqual(recovered.get('next'), { value: 2, version: 1 });
});

for (const suffix of ['corrupt', 'unterminated']) {
  test(`read-only WAL with ${suffix} final line remains readable`, async t => {
    const path = wal('read-only-' + suffix);
    const seed = await reopen(path);
    await seed.set('雪', '🌲');
    const log = contents(path);
    const damaged = suffix === 'corrupt' ? log + '[["bad' : log.trimEnd();
    writeFileSync(path, damaged);
    const deny = () => { throw Object.assign(new Error('read only'), { code: 'EROFS' }); };
    const restoreTruncate = mockFs(t, 'truncateSync', deny);
    const restoreAppend = mockFs(t, 'appendFileSync', deny);
    const s = new MiniStore({ walPath: path });
    try {
      await s.init();
      await s.init();
      assert.deepEqual(s.get('雪'), { value: '🌲', version: 1 });
      await assert.rejects(s.set('blocked', 2), { code: 'EROFS' });
      assert.deepEqual(s.keys(), ['雪']);
      assert.equal(contents(path), damaged);
    } finally {
      restoreAppend();
      restoreTruncate();
    }
    await s.set('next', 3);
    assert.deepEqual((await reopen(path)).keys(), ['next', '雪']);
  });
}

test('a getter writing during cloning cannot bypass the version guard', async () => {
  const path = wal('reentrant');
  const s = await reopen(path);
  await s.set('k', 'original');
  let nested;
  const value = { get data() {
    nested = s.set('k', 'nested', { expectedVersion: 1 });
    return 'outer';
  } };
  await assert.rejects(s.set('k', value, { expectedVersion: 1 }), conflict);
  assert.deepEqual(await nested, { value: 'nested', version: 2 });
  assert.deepEqual((await reopen(path)).get('k'), { value: 'nested', version: 2 });
  assert.equal(contents(path).trimEnd().split('\n').length, 2);
});
