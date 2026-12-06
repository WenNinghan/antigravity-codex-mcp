import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cancelJob, getLiveJobDetail, getOverviewData } from './job-manager.mjs';
import { getAnchorDir } from './ledger.mjs';
import { getModelsCatalog, updateRoutingSettings } from './models-catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(__dirname, 'dashboard-ui.html');

let activeDashboardUrl = null;
let serverInstance = null;
let startPromise = null;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 256 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function probeExistingDashboard(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(800),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data && data.ok && data.app === 'codex-executor-dashboard');
  } catch {
    return false;
  }
}

function tryListen(port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
        const pathname = parsedUrl.pathname;

        if (req.method === 'GET' && pathname === '/') {
          const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(html);
          return;
        }

        if (req.method === 'GET' && pathname === '/api/health') {
          sendJson(res, 200, {
            ok: true,
            app: 'codex-executor-dashboard',
            pid: process.pid,
            anchorDir: getAnchorDir(),
          });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/overview') {
          sendJson(res, 200, getOverviewData(activeDashboardUrl));
          return;
        }

        if (req.method === 'GET' && pathname.startsWith('/api/jobs/')) {
          const jobId = decodeURIComponent(pathname.slice('/api/jobs/'.length));
          const detail = getLiveJobDetail(jobId);
          if (!detail) {
            sendJson(res, 404, { error: `Unknown job_id: ${jobId}` });
            return;
          }
          sendJson(res, 200, detail);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/settings') {
          const body = await readJsonBody(req);
          const updated = updateRoutingSettings(body);
          sendJson(res, 200, {
            ok: true,
            routing: updated,
            modelsCatalog: getModelsCatalog({ includeHidden: false }),
          });
          return;
        }

        if (
          req.method === 'POST' &&
          pathname.startsWith('/api/jobs/') &&
          pathname.endsWith('/cancel')
        ) {
          const jobId = decodeURIComponent(
            pathname.slice('/api/jobs/'.length, -'/cancel'.length)
          );
          const snapshot = await cancelJob({ job_id: jobId });
          sendJson(res, 200, snapshot);
          return;
        }

        sendJson(res, 404, { error: 'Not found' });
      } catch (err) {
        process.stderr.write(`[codex-dashboard] Request error: ${err.message}\n`);
        sendJson(res, 500, { error: err.message || 'Internal server error' });
      }
    });

    server.once('error', (err) => {
      reject(err);
    });

    server.listen(port, '127.0.0.1', () => {
      resolve(server);
    });
  });
}

export function getDashboardUrl() {
  return activeDashboardUrl;
}

export async function ensureDashboardServer({ preferredPort } = {}) {
  if (activeDashboardUrl) {
    return activeDashboardUrl;
  }
  if (startPromise) {
    return startPromise;
  }

  startPromise = (async () => {
    const basePort = Number(preferredPort || process.env.CODEX_DASHBOARD_PORT || 18765);

    for (let offset = 0; offset <= 10; offset++) {
      const port = basePort + offset;
      const alreadyUp = await probeExistingDashboard(port);
      if (alreadyUp) {
        activeDashboardUrl = `http://127.0.0.1:${port}`;
        return activeDashboardUrl;
      }

      try {
        serverInstance = await tryListen(port);
        activeDashboardUrl = `http://127.0.0.1:${port}`;
        process.stderr.write(`[codex-dashboard] Listening on ${activeDashboardUrl}\n`);
        return activeDashboardUrl;
      } catch (err) {
        if (err && err.code === 'EADDRINUSE') {
          continue;
        }
        throw err;
      }
    }

    throw new Error(`Unable to bind dashboard server on ports ${basePort}..${basePort + 10}`);
  })();

  try {
    return await startPromise;
  } finally {
    startPromise = null;
  }
}
