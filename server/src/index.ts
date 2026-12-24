import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { memberRouter } from './routes/member.js';
import { orgRouter } from './routes/org.js';
import { adminRouter } from './routes/admin.js';
import { voxRouter } from './routes/vox.js';
import { twilioRouter } from './routes/twilio.js';
import { startScheduler } from './messaging/scheduler.js';
import { prisma } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isProd = process.env.NODE_ENV === 'production';

const app = express();
// Render terminates TLS at its proxy: one hop so req.ip / req.protocol reflect
// the client (rate limits key on req.ip; Twilio signature URLs use protocol).
app.set('trust proxy', 1);
app.disable('x-powered-by');

// CORS: the app is served same-origin in production (no Origin header → pass),
// so the allowlist only matters when the member app is hosted elsewhere
// (Vercel) and calls this API cross-origin. Open in dev for Vite on :5173.
const corsOrigins = (process.env.CORS_ORIGINS || process.env.PUBLIC_APP_URL || '')
  .split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
app.use(cors(isProd
  ? { origin: (origin, cb) => cb(null, !origin || corsOrigins.includes(origin)) }
  : {}));
// Bodies are small (an answer is ≤2000 chars); the cap stops one client from
// tying up the parser with multi-megabyte JSON.
app.use(express.json({ limit: '64kb' }));

// Health: cheap DB round-trip, timeout-guarded so a wedged pool answers 503
// quickly instead of hanging. Render restarts the instance on repeated 503s.
async function dbReachable(): Promise<boolean> {
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) => setTimeout(() => reject(new Error('health timeout')), 2000).unref?.()),
    ]);
    return true;
  } catch {
    return false;
  }
}
app.get('/api/health', async (_req, res) => {
  const db = await dbReachable();
  res.status(db ? 200 : 503).json({ ok: true, db });
});

app.use('/api/member', memberRouter);
app.use('/api/org', orgRouter);
app.use('/api/admin', adminRouter);
// Messaging layer webhooks (SMS/WhatsApp via Twilio) — see src/messaging/*.
app.use('/api/twilio', twilioRouter);
// LoopedIn Vox — read-only insights layer (internal/org/export). Additive; does
// not touch the routes above. See server/src/routes/vox.ts.
app.use('/api/vox', voxRouter);

// In production we serve the built frontend from the same origin, so the app's
// relative `/api` calls work without any proxy or CORS config. (In dev, Vite
// serves the frontend and proxies /api here instead.)
const webDist = path.resolve(__dirname, '../../web/dist');
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist));
  // Unknown non-API routes fall back to the landing page.
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(webDist, 'index.html'));
  });
}

// Fallback error handler. body-parser attaches a status (413 too large, 400
// malformed JSON) — pass those through as client errors; everything else is a
// 500 with no internals leaked.
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = Number(err?.status || err?.statusCode);
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: status === 413 ? 'request body too large' : 'bad request' });
  }
  console.error(err);
  res.status(500).json({ error: 'internal error' });
});

const PORT = Number(process.env.PORT) || 4000;
let stopScheduler: (() => void) | null = null;
const server = app.listen(PORT, () => {
  console.log(`LoopedIn API listening on http://localhost:${PORT}`);
  stopScheduler = startScheduler();
});

// A rejected promise inside an Express 4 async handler isn't routed to the
// error handler; without this, one failed DB call would crash the whole
// instance (Node exits on unhandled rejections) and drop every in-flight
// request with it. Log and keep serving.
process.on('unhandledRejection', (e) => console.error('unhandled rejection', e));

// Graceful shutdown: Render sends SIGTERM on deploy/scale-down. Stop taking
// connections, let in-flight requests finish, release DB connections (the
// Supabase pooler has a small slot budget), then exit. Hard-exit after 10s so
// a stuck request can't block the deploy.
function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  stopScheduler?.();
  const forceExit = setTimeout(() => process.exit(1), 10_000);
  forceExit.unref?.();
  server.close(() => {
    prisma.$disconnect().catch(() => undefined).finally(() => process.exit(0));
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
