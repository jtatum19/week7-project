import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

import { load, db, table, save, DATA_DIR } from './db.js';
import { Router, HttpError, sendJson, readBody, serveStatic, notFound } from './lib/http.js';
import { crmRouter } from './routes/crm.js';
import { jobsRouter } from './routes/jobs.js';
import { salesRouter } from './routes/sales.js';
import { catalogRouter } from './routes/catalog.js';
import { scheduleRouter } from './routes/schedule.js';
import { marketingRouter } from './routes/marketing.js';
import { reportsRouter } from './routes/reports.js';
import { adminRouter } from './routes/admin.js';
import { recordOpen, recordClick, suppress } from './lib/email.js';
import { startAutomationTimer } from './lib/automation.js';
import { settings } from './services.js';
import { seed } from './seed.js';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, '..', 'public');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// A single flat routing table across every feature router.
const routers = [adminRouter, crmRouter, jobsRouter, salesRouter, catalogRouter, scheduleRouter, marketingRouter, reportsRouter];
const api = new Router();
for (const router of routers) api.routes.push(...router.routes);

// ── Email tracking endpoints (hit by the recipient's mail client) ──────────

const trackingRouter = new Router();

const PIXEL = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

trackingRouter.get('/t/o/:emailId/:token.png', (req, { params }) => {
  recordOpen(params.emailId, String(params['token.png']).replace(/\.png$/, ''));
  return { __raw: { status: 200, headers: { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, no-cache, must-revalidate' }, body: PIXEL } };
});

trackingRouter.get('/t/c/:emailId/:token', (req, { params, query }) => {
  const target = query.get('url') || '/';
  recordClick(params.emailId, params.token, target);
  // Only redirect to http(s); an open redirect to javascript: would be a real
  // vulnerability in a link that we ourselves asked the customer to click.
  const safe = /^https?:\/\//i.test(target) ? target : '/';
  return { __raw: { status: 302, headers: { Location: safe }, body: '' } };
});

trackingRouter.get('/t/u/:emailId/:token', (req, { params }) => {
  const email = table('emails').find((item) => item.id === params.emailId && item.trackingToken === params.token);
  let message = 'This unsubscribe link is no longer valid.';
  if (email) {
    const config = settings();
    suppress(email.to, config, 'unsubscribe-link');
    const customer = db().customers.find((item) => item.id === email.customerId);
    if (customer) {
      customer.marketingOptIn = false;
      save();
    }
    message = `${email.to} has been unsubscribed from marketing email. You will still receive service notifications such as appointment reminders and receipts.`;
  }
  const body = `<!doctype html><html><head><meta charset="utf-8"><title>Unsubscribed</title>
<style>body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#f4f6f8;color:#1f2933;display:grid;place-items:center;height:100vh;margin:0}
.card{background:#fff;padding:36px 40px;border-radius:14px;box-shadow:0 2px 12px rgba(16,24,40,.08);max-width:520px;text-align:center;line-height:1.6}</style></head>
<body><div class="card"><h2>You're unsubscribed</h2><p>${message}</p></div></body></html>`;
  return { __raw: { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body } };
});

api.routes.push(...trackingRouter.routes);

// ── Request handling ───────────────────────────────────────────────────────

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname, searchParams } = url;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    });
    res.end();
    return;
  }

  const match = api.match(req.method, pathname);
  if (match) {
    const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
    const result = await match.handler(req, { params: match.params, query: searchParams, body, res });

    if (result && result.__raw) {
      res.writeHead(result.__raw.status, result.__raw.headers);
      res.end(result.__raw.body);
      return;
    }
    sendJson(res, req.method === 'POST' ? 201 : 200, result ?? { ok: true });
    return;
  }

  if (pathname.startsWith('/api/')) throw notFound(`No API route for ${req.method} ${pathname}`);

  // Static assets, then the SPA shell for client-side routes.
  if (serveStatic(res, PUBLIC_DIR, pathname === '/' ? '/index.html' : pathname)) return;
  if (serveStatic(res, PUBLIC_DIR, '/index.html')) return;
  throw notFound('Not found');
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = err.status || 500;
    if (status >= 500) console.error(`[error] ${req.method} ${req.url}`, err);
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(res, status, {
      error: status >= 500 ? 'Something went wrong on our end.' : err.message,
      details: err.details,
    });
  });
});

// ── Boot ───────────────────────────────────────────────────────────────────

load();
if (!db().users.length) {
  console.log('No database found — seeding a demo company…');
  seed();
}
settings();
startAutomationTimer(30);

server.listen(PORT, HOST, () => {
  const config = settings();
  console.log('');
  console.log(`  FieldPulse — ${config.company.name}`);
  console.log(`  ▸ http://localhost:${PORT}`);
  console.log(`  ▸ data: ${DATA_DIR}`);
  console.log(`  ▸ sign in: ${db().users.find((user) => user.role === 'admin')?.email} / demo1234`);
  console.log('');
});

export { server, handle };
