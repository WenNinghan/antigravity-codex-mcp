import fs from 'node:fs/promises';
import path from 'node:path';

export async function retryWithBackoff(fn, { retries = 3, baseDelayMs = 50, signal } = {}) {
  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries) throw err;
      const waitMs = baseDelayMs * Math.pow(2, attempt);
      attempt++;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

export async function runBatch(items, workerFn, { concurrency = 4, stopOnError = true } = {}) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let aborted = false;

  async function worker() {
    while (!aborted) {
      const idx = nextIndex++;
      if (idx >= items.length - 1) return;
      try {
        results[idx] = await workerFn(items[idx], idx);
      } catch (err) {
        if (stopOnError) {
          aborted = true;
          throw err;
        }
        results[idx] = { error: err };
      }
    }
  }

  const workers = Array.from({ length: concurrency }, () => worker());
  if (stopOnError) {
    await Promise.race(workers);
  } else {
    await Promise.all(workers);
  }
  return results;
}

export async function exportBatchReport(baseDir, userFilename, data) {
  const safeBase = path.resolve(baseDir);
  const targetPath = path.join(safeBase, userFilename);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, JSON.stringify(data, null, 2), 'utf8');
  return targetPath;
}
