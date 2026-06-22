/**
 * Dashboard Server — Serves the MADDA-TRACK lifecycle dashboard.
 *
 * Copies the latest lifecycle.json from logs/ into the dashboard directory,
 * then serves the dashboard on http://localhost:3000.
 *
 * Usage:
 *   npx tsx dashboard/serve.ts
 *   npm run dashboard
 */

import { createServer } from 'node:http';
import { readFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PORT = 3000;
const DASHBOARD_DIR = __dirname;
const LOGS_DIR = join(__dirname, '..', 'logs');

// MIME types
const MIME: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Copy lifecycle.json to dashboard dir on each request
function syncLifecycleData(): void {
  const src = join(LOGS_DIR, 'lifecycle.json');
  const dest = join(DASHBOARD_DIR, 'lifecycle.json');

  if (existsSync(src)) {
    try {
      copyFileSync(src, dest);
    } catch {
      // ignore copy errors
    }
  }
}

const server = createServer((req, res) => {
  // Sync data on every request (fast — just a file copy)
  syncLifecycleData();

  let filePath = req.url?.split('?')[0] || '/';
  if (filePath === '/') filePath = '/index.html';

  const fullPath = join(DASHBOARD_DIR, filePath);

  // Security: don't allow directory traversal
  if (!fullPath.startsWith(DASHBOARD_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!existsSync(fullPath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const ext = extname(fullPath);
  const mime = MIME[ext] || 'application/octet-stream';

  try {
    const content = readFileSync(fullPath);
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(content);
  } catch (err) {
    res.writeHead(500);
    res.end('Internal server error');
  }
});

server.listen(PORT, () => {
  console.log('');
  console.log('╔═══════════════════════════════════════════════════════════╗');
  console.log('║  MADDA-TRACK Dashboard                                   ║');
  console.log(`║  http://localhost:${PORT}                                    ║`);
  console.log('╚═══════════════════════════════════════════════════════════╝');
  console.log('');

  const src = join(LOGS_DIR, 'lifecycle.json');
  if (existsSync(src)) {
    console.log(`✅ Data source: ${src}`);
    syncLifecycleData();
  } else {
    console.log(`⚠️  No lifecycle.json found at ${src}`);
    console.log(`   Run "npm run dev:submit" to generate data.`);
  }

  console.log(`\nPress Ctrl+C to stop.\n`);
});
