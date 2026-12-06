import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export class ConflictError extends Error {
  constructor(message = 'Version conflict') {
    super(message);
    this.name = 'ConflictError';
    this.code = 'CONFLICT';
  }
}

function assertValidKey(key) {
  if (typeof key !== 'string') {
    throw new TypeError('Key must be a string');
  }
}

function computeExpiresAt(ttlMs, now = Date.now()) {
  if (ttlMs === undefined || ttlMs === null || ttlMs === 0) {
    return null;
  }
  if (typeof ttlMs !== 'number' || Number.isNaN(ttlMs)) {
    throw new TypeError('ttlMs must be a number');
  }
  if (ttlMs === Infinity) {
    return null;
  }
  return now + ttlMs;
}

function isExpired(entry, now = Date.now()) {
  return entry.expiresAt !== null && now >= entry.expiresAt;
}

function isPlainRecord(obj) {
  return obj !== null && typeof obj === 'object' && !Array.isArray(obj);
}

function isValidLeafRecord(record) {
  if (!isPlainRecord(record)) {
    return false;
  }
  if (record.op === 'set') {
    if (typeof record.key !== 'string') {
      return false;
    }
    if (typeof record.version !== 'number' || !Number.isInteger(record.version) || record.version < 1) {
      return false;
    }
    if (
      record.expiresAt !== null &&
      (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt))
    ) {
      return false;
    }
    return true;
  }
  if (record.op === 'del') {
    return typeof record.key === 'string';
  }
  return false;
}

function isValidWalRecord(record) {
  if (!isPlainRecord(record)) {
    return false;
  }
  if (record.op === 'tx') {
    return Array.isArray(record.ops) && record.ops.every(isValidLeafRecord);
  }
  return isValidLeafRecord(record);
}

function applyWalRecord(entries, record) {
  if (record.op === 'set') {
    entries.set(record.key, {
      value: structuredClone(record.value),
      version: record.version,
      expiresAt: record.expiresAt
    });
  } else if (record.op === 'del') {
    entries.delete(record.key);
  } else if (record.op === 'tx') {
    for (const op of record.ops) {
      applyWalRecord(entries, op);
    }
  }
}

class MiniTransaction {
  #store;
  #snapshot;
  #readSet = new Map();
  #writeSet = new Map();
  #staged = new Map();
  #closed = false;

  constructor(store, snapshot) {
    this.#store = store;
    this.#snapshot = snapshot;
  }

  #ensureOpen() {
    if (this.#closed) {
      throw new Error('Transaction is already closed');
    }
  }

  #baseVersion(key) {
    const snap = this.#snapshot.get(key);
    return snap ? snap.version : 0;
  }

  get(key) {
    this.#ensureOpen();
    assertValidKey(key);

    if (this.#staged.has(key)) {
      const staged = this.#staged.get(key);
      if (staged.op === 'del' || isExpired(staged, Date.now())) {
        return null;
      }
      return {
        value: structuredClone(staged.value),
        version: staged.version
      };
    }

    const baseVersion = this.#baseVersion(key);
    if (!this.#readSet.has(key)) {
      this.#readSet.set(key, baseVersion);
    }

    const snap = this.#snapshot.get(key);
    if (!snap || isExpired(snap, Date.now())) {
      return null;
    }

    return {
      value: structuredClone(snap.value),
      version: snap.version
    };
  }

  set(key, value, options = {}) {
    this.#ensureOpen();
    assertValidKey(key);
    const { ttlMs } = options ?? {};

    const now = Date.now();
    const expiresAt = computeExpiresAt(ttlMs, now);
    const baseVersion = this.#baseVersion(key);

    if (!this.#writeSet.has(key)) {
      this.#writeSet.set(key, baseVersion);
    }

    const version = baseVersion + 1;
    this.#staged.set(key, {
      op: 'set',
      value: structuredClone(value),
      version,
      expiresAt
    });
  }

  delete(key) {
    this.#ensureOpen();
    assertValidKey(key);

    const now = Date.now();
    let wasLive = false;

    if (this.#staged.has(key)) {
      const staged = this.#staged.get(key);
      wasLive = staged.op === 'set' && !isExpired(staged, now);
    } else {
      const snap = this.#snapshot.get(key);
      wasLive = Boolean(snap && !isExpired(snap, now));
    }

    const baseVersion = this.#baseVersion(key);
    if (!this.#writeSet.has(key)) {
      this.#writeSet.set(key, baseVersion);
    }

    if (this.#snapshot.has(key)) {
      this.#staged.set(key, { op: 'del' });
    } else {
      this.#staged.delete(key);
    }

    return wasLive;
  }

  rollback() {
    this.#ensureOpen();
    this.#closed = true;
    this.#staged.clear();
    this.#readSet.clear();
    this.#writeSet.clear();
  }

  async commit() {
    this.#ensureOpen();
    this.#closed = true;

    const checks = new Map(this.#readSet);
    for (const [key, version] of this.#writeSet) {
      checks.set(key, version);
    }

    const ops = [];
    for (const [key, entry] of this.#staged) {
      if (entry.op === 'set') {
        ops.push({
          op: 'set',
          key,
          value: structuredClone(entry.value),
          version: entry.version,
          expiresAt: entry.expiresAt
        });
      } else {
        ops.push({ op: 'del', key });
      }
    }

    return this.#store._commitTransaction(checks, ops);
  }
}

export class MiniStore {
  #walPath;
  #entries = new Map();
  #writeQueue = Promise.resolve();
  #needsLeadingNewline = false;

  constructor(options = {}) {
    const { walPath = null } = options ?? {};
    this.#walPath = walPath ?? null;
  }

  #enqueueWrite(fn) {
    const run = this.#writeQueue.then(fn, fn);
    this.#writeQueue = run.catch(() => {});
    return run;
  }

  #getLiveEntry(key, now = Date.now()) {
    const entry = this.#entries.get(key);
    if (!entry) {
      return null;
    }
    if (isExpired(entry, now)) {
      this.#entries.delete(key);
      return null;
    }
    return entry;
  }

  #liveVersion(key, now = Date.now()) {
    const entry = this.#getLiveEntry(key, now);
    return entry ? entry.version : 0;
  }

  async #ensureWalDir() {
    if (this.#walPath) {
      await mkdir(dirname(this.#walPath), { recursive: true });
    }
  }

  async #appendWalRecord(record) {
    if (!this.#walPath) {
      return;
    }
    await this.#ensureWalDir();
    const prefix = this.#needsLeadingNewline ? '\n' : '';
    const line = `${prefix}${JSON.stringify(record)}\n`;
    await appendFile(this.#walPath, line, 'utf8');
    this.#needsLeadingNewline = false;
  }

  async init() {
    return this.#enqueueWrite(async () => {
      if (!this.#walPath) {
        return;
      }

      let raw;
      try {
        raw = await readFile(this.#walPath, 'utf8');
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          this.#entries = new Map();
          this.#needsLeadingNewline = false;
          return;
        }
        throw err;
      }

      if (raw.length === 0) {
        this.#entries = new Map();
        this.#needsLeadingNewline = false;
        return;
      }

      const rawLines = raw.split(/\r?\n/);
      while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === '') {
        rawLines.pop();
      }

      const nextEntries = new Map();
      const validLines = [];
      let hadCorruptTrailingLine = false;

      for (let i = 0; i < rawLines.length; i += 1) {
        const line = rawLines[i].trim();
        if (line === '') {
          continue;
        }

        let parsed;
        let valid = false;
        try {
          parsed = JSON.parse(line);
          valid = isValidWalRecord(parsed);
        } catch {
          valid = false;
        }

        if (!valid) {
          if (i === rawLines.length - 1) {
            hadCorruptTrailingLine = true;
            break;
          }
          throw new Error(`Corrupt WAL record at line ${i + 1}`);
        }

        applyWalRecord(nextEntries, parsed);
        validLines.push(line);
      }

      this.#entries = nextEntries;

      if (hadCorruptTrailingLine) {
        const cleaned = validLines.length > 0 ? `${validLines.join('\n')}\n` : '';
        await writeFile(this.#walPath, cleaned, 'utf8');
        this.#needsLeadingNewline = false;
      } else {
        this.#needsLeadingNewline = rawLines.length > 0 && !raw.endsWith('\n');
      }
    });
  }

  get(key) {
    assertValidKey(key);
    const entry = this.#getLiveEntry(key, Date.now());
    if (!entry) {
      return null;
    }
    return {
      value: structuredClone(entry.value),
      version: entry.version
    };
  }

  async set(key, value, options = {}) {
    assertValidKey(key);
    const { ttlMs, expectedVersion } = options ?? {};
    const clonedValue = structuredClone(value);

    return this.#enqueueWrite(async () => {
      const now = Date.now();
      const currentVersion = this.#liveVersion(key, now);

      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new ConflictError(
          `Expected version ${expectedVersion} for key "${key}", got ${currentVersion}`
        );
      }

      const newVersion = currentVersion + 1;
      const expiresAt = computeExpiresAt(ttlMs, now);
      const record = {
        op: 'set',
        key,
        value: clonedValue,
        version: newVersion,
        expiresAt
      };

      await this.#appendWalRecord(record);

      this.#entries.set(key, {
        value: structuredClone(clonedValue),
        version: newVersion,
        expiresAt
      });

      return {
        value: structuredClone(clonedValue),
        version: newVersion
      };
    });
  }

  async delete(key, options = {}) {
    assertValidKey(key);
    const { expectedVersion } = options ?? {};

    return this.#enqueueWrite(async () => {
      const now = Date.now();
      const currentVersion = this.#liveVersion(key, now);

      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new ConflictError(
          `Expected version ${expectedVersion} for key "${key}", got ${currentVersion}`
        );
      }

      if (currentVersion === 0) {
        return false;
      }

      await this.#appendWalRecord({ op: 'del', key });
      this.#entries.delete(key);
      return true;
    });
  }

  keys(prefix = '') {
    if (typeof prefix !== 'string') {
      throw new TypeError('prefix must be a string');
    }
    const now = Date.now();
    const result = [];
    for (const [key, entry] of this.#entries) {
      if (isExpired(entry, now)) {
        this.#entries.delete(key);
        continue;
      }
      if (key.startsWith(prefix)) {
        result.push(key);
      }
    }
    result.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return result;
  }

  beginTransaction() {
    const now = Date.now();
    const snapshot = new Map();
    for (const [key, entry] of this.#entries) {
      if (isExpired(entry, now)) {
        this.#entries.delete(key);
        continue;
      }
      snapshot.set(key, {
        value: entry.value,
        version: entry.version,
        expiresAt: entry.expiresAt
      });
    }
    return new MiniTransaction(this, snapshot);
  }

  async _commitTransaction(checks, ops) {
    return this.#enqueueWrite(async () => {
      const now = Date.now();

      for (const [key, expectedVersion] of checks) {
        const currentVersion = this.#liveVersion(key, now);
        if (currentVersion !== expectedVersion) {
          throw new ConflictError(
            `Transaction conflict on key "${key}": expected version ${expectedVersion}, got ${currentVersion}`
          );
        }
      }

      if (ops.length > 0) {
        await this.#appendWalRecord({ op: 'tx', ops });

        for (const op of ops) {
          if (op.op === 'set') {
            this.#entries.set(op.key, {
              value: structuredClone(op.value),
              version: op.version,
              expiresAt: op.expiresAt
            });
          } else if (op.op === 'del') {
            this.#entries.delete(op.key);
          }
        }
      }

      return {
        committed: true,
        operations: ops.length
      };
    });
  }

  async compact() {
    return this.#enqueueWrite(async () => {
      if (!this.#walPath) {
        return;
      }

      await this.#ensureWalDir();

      const now = Date.now();
      const lines = [];
      for (const [key, entry] of this.#entries) {
        if (isExpired(entry, now)) {
          this.#entries.delete(key);
          continue;
        }
        lines.push(
          JSON.stringify({
            op: 'set',
            key,
            value: entry.value,
            version: entry.version,
            expiresAt: entry.expiresAt
          })
        );
      }

      const content = lines.length > 0 ? `${lines.join('\n')}\n` : '';
      const tmpPath = `${this.#walPath}.${process.pid}.${Date.now()}.tmp`;

      try {
        await writeFile(tmpPath, content, 'utf8');
        await rename(tmpPath, this.#walPath);
        this.#needsLeadingNewline = false;
      } catch (err) {
        try {
          await unlink(tmpPath);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
    });
  }
}
