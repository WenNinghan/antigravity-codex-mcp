import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export class ConflictError extends Error {
  constructor(key) {
    super(`Version conflict for key ${JSON.stringify(key)}`);
    this.name = 'ConflictError';
    this.code = 'CONFLICT';
  }
}

function live(entry, now) {
  return entry && (entry.expiresAt === null || now < entry.expiresAt);
}

function read(entry) {
  return entry ? { value: structuredClone(entry.value), version: entry.version } : null;
}

function makeEntry(value, version, ttlMs, now) {
  return { value, version, expiresAt: ttlMs > 0 ? now + ttlMs : null };
}

// Each line contains one batch. A null entry denotes deletion, including for
// keys whose stored JSON value happens to be null (wrapped in a live entry).
function apply(entries, batch) {
  for (const [key, entry] of batch) {
    if (entry === null) entries.delete(key);
    else entries.set(key, entry);
  }
}

export class MiniStore {
  #entries = new Map();
  #walPath;
  #initialized = false;
  #walBytes = 0; // Byte length of the committed prefix, excluding any torn suffix.
  #needsTruncate = false;
  #needsNewline = false;
  #sequence = 0;
  #lastWrite = new Map();

  constructor({ walPath = null } = {}) {
    this.#walPath = walPath;
  }

  #load() {
    if (this.#initialized) return;
    if (this.#walPath !== null) {
      let data;
      try {
        data = readFileSync(this.#walPath, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        data = '';
      }
      const recovered = new Map();
      const lines = data.split('\n');
      if (lines.at(-1) === '') lines.pop();
      let offset = 0;
      for (const [index, line] of lines.entries()) {
        let batch;
        try {
          batch = JSON.parse(line);
        } catch (error) {
          if (index !== lines.length - 1) throw error;
          this.#needsTruncate = true;
          break;
        }
        apply(recovered, batch);
        this.#needsNewline = index === lines.length - 1 && !data.endsWith('\n');
        offset += Buffer.byteLength(line) + (this.#needsNewline ? 0 : 1);
      }
      this.#walBytes = offset;
      this.#entries = recovered;
    }
    this.#initialized = true;
  }

  async init() {
    this.#load();
  }

  #commit(batch) {
    // Keep validation, append, and publication in one event-loop turn.
    if (this.#walPath !== null) {
      mkdirSync(dirname(this.#walPath), { recursive: true });
      if (this.#needsTruncate) {
        try {
          truncateSync(this.#walPath, this.#walBytes);
        } catch (error) {
          if (error.code !== 'ENOENT' || this.#walBytes !== 0) throw error;
        }
        this.#needsTruncate = false;
      }
      const record = (this.#needsNewline ? '\n' : '') + JSON.stringify(batch) + '\n';
      try {
        appendFileSync(this.#walPath, record);
      } catch (error) {
        // Keep the pre-append boundary and in-memory snapshot for retrying writers.
        this.#needsTruncate = true;
        throw error;
      }
      this.#walBytes += Buffer.byteLength(record);
      this.#needsNewline = false;
    }
    apply(this.#entries, batch);
    this.#sequence++;
    for (const [key] of batch) this.#lastWrite.set(key, this.#sequence);
  }

  #version(key, now) {
    const entry = this.#entries.get(key);
    return live(entry, now) ? entry.version : 0;
  }

  get(key) {
    this.#load();
    const entry = this.#entries.get(key);
    return live(entry, Date.now()) ? read(entry) : null;
  }

  async set(key, value, { ttlMs, expectedVersion } = {}) {
    const cloned = structuredClone(value);
    this.#load();
    const now = Date.now();
    const version = this.#version(key, now);
    if (expectedVersion !== undefined && version !== expectedVersion) throw new ConflictError(key);
    const entry = makeEntry(cloned, version + 1, ttlMs, now);
    this.#commit([[key, entry]]);
    return read(entry);
  }

  async delete(key, { expectedVersion } = {}) {
    this.#load();
    const version = this.#version(key, Date.now());
    if (expectedVersion !== undefined && version !== expectedVersion) throw new ConflictError(key);
    if (version === 0) return false;
    this.#commit([[key, null]]);
    return true;
  }

  keys(prefix = '') {
    this.#load();
    const now = Date.now();
    return Array.from(this.#entries)
      .filter(([key, entry]) => key.startsWith(prefix) && live(entry, now))
      .map(([key]) => key).sort();
  }

  beginTransaction() {
    this.#load();
    const started = Date.now();
    const sequence = this.#sequence;
    // Published entries are immutable internally, so a shallow snapshot is enough.
    const snapshot = new Map(Array.from(this.#entries).filter(([, entry]) => live(entry, started)));
    const reads = new Set();
    const writes = new Map();
    let closed = false;
    const checkOpen = () => {
      if (closed) throw new Error('Transaction is closed');
    };
    const baseVersion = key => snapshot.get(key)?.version ?? 0;
    const visible = key => {
      if (!writes.has(key)) return snapshot.get(key);
      const entry = writes.get(key);
      return live(entry, Date.now()) ? entry : null;
    };
    const store = this;
    return {
      get(key) {
        checkOpen();
        reads.add(key);
        return read(visible(key));
      },
      set(key, value, { ttlMs } = {}) {
        checkOpen();
        writes.set(key, makeEntry(structuredClone(value), baseVersion(key) + 1, ttlMs, Date.now()));
      },
      delete(key) {
        checkOpen();
        const existed = Boolean(visible(key));
        writes.set(key, null);
        return existed;
      },
      rollback() {
        checkOpen();
        closed = true;
        writes.clear();
      },
      async commit() {
        checkOpen();
        closed = true;
        const now = Date.now();
        for (const key of new Set([...reads, ...writes.keys()])) {
          if (store.#lastWrite.get(key) > sequence || store.#version(key, now) !== baseVersion(key)) {
            throw new ConflictError(key);
          }
        }
        store.#commit(Array.from(writes));
        return { committed: true, operations: writes.size };
      }
    };
  }

  async compact() {
    if (this.#walPath === null) return;
    this.#load();
    const now = Date.now();
    const entries = new Map(Array.from(this.#entries).filter(([, entry]) => live(entry, now)));
    const temp = this.#walPath + '.' + randomUUID() + '.tmp';
    mkdirSync(dirname(this.#walPath), { recursive: true });
    try {
      const data = entries.size ? JSON.stringify(Array.from(entries)) + '\n' : '';
      writeFileSync(temp, data, { flag: 'wx' });
      renameSync(temp, this.#walPath);
      this.#walBytes = Buffer.byteLength(data);
      this.#needsTruncate = false;
      this.#needsNewline = false;
      this.#entries = entries;
    } finally {
      rmSync(temp, { force: true });
    }
  }
}
