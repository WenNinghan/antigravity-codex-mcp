# `MiniStore` Specification

Build a zero-dependency Node.js ESM transactional key-value store with Write-Ahead Log (WAL) persistence, TTL expiration, optimistic concurrency control (OCC), and WAL compaction in `src/mini-store.mjs`.

## Exports

1. `export class ConflictError extends Error`
   - Must have `this.name = 'ConflictError'` and `this.code = 'CONFLICT'`.

2. `export class MiniStore`

### Constructor & Initialization

- `new MiniStore({ walPath = null } = {})`
  - If `walPath` is provided, operations mutate the WAL file in append mode (ensuring parent directories exist). If `walPath` is `null`, the store operates purely in memory.
- `async init()`
  - Must be idempotent/safe to call even if `walPath` does not exist yet or `walPath` is `null`.
  - If `walPath` exists, replay all valid committed WAL records in order to restore keys, values, versions, and TTL expiration timestamps.
  - **Crash tolerance**: If the final line of the WAL is truncated or invalid JSON (e.g., crash mid-write without trailing newline or partial JSON), `init()` MUST ignore only that corrupt trailing partial line and still recover all prior valid records without throwing.

### Core Operations

- **Key safety**: Keys MUST be arbitrary strings including `"__proto__"`, `"constructor"`, `"toString"`, `"hasOwnProperty"`, and `"valueOf"` without prototype-pollution or lookup collisions.
- **Value isolation**: Stored JSON-serializable values (including nested objects/arrays) MUST be isolated (e.g., via `structuredClone`) on both write and read so mutating caller objects after `set()` or after `get()` never mutates internal store state.
- **TTL expiration**:
  - When `ttlMs > 0` is passed, record `expiresAt = Date.now() + ttlMs`.
  - A key is expired once `Date.now() >= expiresAt`. Expired keys behave identically to missing keys (`get` returns `null`, `keys` excludes them, effective version is `0`).
  - Passing `ttlMs: 0` or omitting `ttlMs` means no expiration.

#### `get(key)`
- Synchronous (or wait: keep `get`, `keys` synchronous! Let's specify synchronous for `get` and `keys`, and `async` for `set`, `delete`, `tx.commit`, `init`, `compact` so WAL writes can be awaited cleanly).
- Signature: `get(key)` -> returns `{ value, version }` if present and not expired, otherwise `null`.

#### `async set(key, value, { ttlMs, expectedVersion } = {})`
- Checks `expectedVersion` if `expectedVersion !== undefined`:
  - Current version is the live entry's `version`, or `0` if missing or expired.
  - If `currentVersion !== expectedVersion`, throw `ConflictError` without modifying state or writing WAL.
- Otherwise increments version (`newVersion = currentVersion + 1`), stores cloned value + optional `expiresAt`, appends to WAL (if `walPath`), and returns `{ value, version: newVersion }`.

#### `async delete(key, { expectedVersion } = {})`
- Checks `expectedVersion` if `expectedVersion !== undefined`:
  - Current version is the live entry's `version`, or `0` if missing or expired.
  - If `currentVersion !== expectedVersion`, throw `ConflictError` without modifying state or writing WAL.
- If key is missing or expired (and `expectedVersion` was omitted or `0`), returns `false`.
- Otherwise deletes the key, appends delete record to WAL (if `walPath`), and returns `true`.

#### `keys(prefix = '')`
- Returns an array of all non-expired keys starting with `prefix`, sorted lexicographically (`a < b ? -1 : a > b ? 1 : 0`).

### Optimistic Transactions: `beginTransaction()`

- Synchronous `beginTransaction()` returns a transaction object `tx` capturing a snapshot of the store's live versions at start time.
- **`tx.get(key)`** (synchronous):
  - Read-your-own-writes: if `tx` has staged a `set` or `delete` on `key`, return `{ value, version }` (or `null` if staged delete, or `null` if staged TTL expired).
  - Otherwise return a snapshot read from the store's state **as of `beginTransaction()`** (isolated from external writes that happened after `beginTransaction()`!).
  - Records `key` in the transaction's read-set with the version observed at `beginTransaction()` (`0` if missing/expired at start).
- **`tx.set(key, value, { ttlMs } = {})`** (synchronous):
  - Stages a write in `tx` (does NOT mutate `store` or WAL until `commit()`).
  - Inside `tx`, `tx.get(key)` immediately reflects the staged value with provisional version `(baseVersion + 1)`.
- **`tx.delete(key)`** (synchronous):
  - Stages a deletion in `tx` (returns `true` if `key` was live in `tx`, else `false`).
- **`tx.rollback()`** (synchronous):
  - Discards all staged changes and marks `tx` as closed. Calling `rollback()` or `commit()` again after completion MUST throw an `Error`.
- **`async tx.commit()`**:
  - Marks `tx` as closed (calling `commit()` or `rollback()` twice throws an `Error`).
  - **Optimistic Concurrency Control (Atomicity)**:
    - Before applying ANY write, verify for every key in `tx`'s read-set AND write-set that its current live version in `store` still equals the version observed at `beginTransaction()` (if a key was missing at `beginTransaction()`, its current live version must still be `0`).
    - If ANY key changed externally since `beginTransaction()`, reject with `ConflictError` and apply **zero** changes to `store` or WAL.
  - If all checks pass, apply all staged sets/deletes atomically in `store`, persist a single atomic transaction commit entry to WAL (if `walPath`), and return `{ committed: true, operations: <count> }`.

### WAL Compaction: `async compact()`

- If `walPath` is `null`, resolves immediately.
- Purges expired entries, deleted tombstones, and historical overwrites by writing a clean snapshot of only currently live entries (preserving each entry's `value`, `version`, and remaining `expiresAt`) to a temporary file and atomically replacing `walPath`.
- After `compact()`, creating a new `MiniStore({ walPath })` and calling `await init()` restores the exact live keys, values, and `version` numbers.
