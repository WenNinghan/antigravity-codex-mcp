import { ensureDashboardServer } from './dashboard-server.mjs';

const url = await ensureDashboardServer();
process.stderr.write(`[codex-dashboard-standalone] Ready at ${url}\n`);

function shutdown() {
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
