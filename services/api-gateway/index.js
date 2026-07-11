'use strict';

/**
 * API Gateway (Cloud layer)
 * -------------------------
 * Single entry point for web/mobile clients.
 *   /                 -> control dashboard (static SPA)
 *   /api-docs         -> Swagger UI (OpenAPI)
 *   /api/auth/*       -> auth-service        (public: login, verify)
 *   /api/config/*     -> config-service      (protected: valid JWT required)
 *   /api/dashboard/*  -> dashboard-service   (protected: valid JWT required)
 *   /api/notifications -> alert-service      (protected: valid JWT required)
 *   /api/health/*     -> service health aggregation (public)
 * Applies a simple per-IP rate limit and validates JWTs locally with the shared
 * secret before forwarding to protected services.
 */

const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const swaggerUi = require('swagger-ui-express');
const { logger } = require('@aqua/common');
const openapi = require('./openapi.json');

const log = logger('api-gateway');
const PORT = 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';
const AUTH_URL = process.env.AUTH_URL;
const CONFIG_URL = process.env.CONFIG_URL;
const DASHBOARD_URL = process.env.DASHBOARD_URL;
const NOTIFICATIONS_URL = process.env.NOTIFICATIONS_URL;

const RATE_WINDOW_MS = 60000;
const RATE_MAX = 600;
const hits = new Map();

const app = express();
app.use(express.json());

// ── rate limiting (applied to /api/* only) ─────────────────────────────
app.use('/api', (req, res, next) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  let rec = hits.get(ip);
  if (!rec || now > rec.reset) rec = { count: 0, reset: now + RATE_WINDOW_MS };
  rec.count += 1;
  hits.set(ip, rec);
  res.set('X-RateLimit-Limit', String(RATE_MAX));
  res.set('X-RateLimit-Remaining', String(Math.max(0, RATE_MAX - rec.count)));
  if (rec.count > RATE_MAX) return res.status(429).json({ error: 'rate limit exceeded' });
  next();
});

// ── JWT validation ─────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'missing bearer token' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'invalid or expired token' });
  }
}

// ── transparent JSON forwarder ─────────────────────────────────────────
function forwardTo(base) {
  return async (req, res) => {
    const target = base + req.url; // req.url is the path after the mount point (+ query)
    const headers = {};
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
    if (req.headers.authorization) headers.authorization = req.headers.authorization;
    const init = { method: req.method, headers };
    if (!['GET', 'HEAD'].includes(req.method) && req.body && Object.keys(req.body).length) {
      init.body = JSON.stringify(req.body);
      if (!headers['content-type']) headers['content-type'] = 'application/json';
    }
    try {
      const r = await fetch(target, init);
      const text = await r.text();
      res.status(r.status);
      const ct = r.headers.get('content-type');
      if (ct) res.set('content-type', ct);
      res.send(text);
    } catch (err) {
      log.error('upstream unavailable', { target, err: err.message });
      res.status(502).json({ error: 'upstream unavailable', detail: err.message });
    }
  };
}

// ── service health aggregation ─────────────────────────────────────────
async function servicesHealth(_req, res) {
  const targets = {
    'auth-service': AUTH_URL,
    'config-service': CONFIG_URL,
    'dashboard-service': DASHBOARD_URL,
    'alert-service': NOTIFICATIONS_URL,
  };
  const services = { 'api-gateway': 'up' };
  await Promise.all(
    Object.entries(targets).map(async ([name, url]) => {
      try {
        const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
        services[name] = r.ok ? 'up' : 'down';
      } catch {
        services[name] = 'down';
      }
    })
  );
  res.json({ services });
}

// ── routes ─────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'api-gateway' }));
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openapi, { customSiteTitle: 'Aquaculture API' }));
app.get('/api', (_req, res) =>
  res.json({
    service: 'api-gateway',
    docs: '/api-docs',
    dashboard: '/',
    routes: ['/api/auth/*', '/api/config/*', '/api/dashboard/*', '/api/notifications', '/api/health/services'],
  })
);

app.get('/api/health/services', servicesHealth);
app.use('/api/auth', forwardTo(AUTH_URL)); // public
app.use('/api/config', requireAuth, forwardTo(CONFIG_URL)); // protected
app.use('/api/dashboard', requireAuth, forwardTo(DASHBOARD_URL)); // protected
// alert-service only exposes /notifications (not /), so forward explicitly
// rather than mounting the generic prefix-stripping forwarder here.
app.get('/api/notifications', requireAuth, async (_req, res) => {
  try {
    const r = await fetch(`${NOTIFICATIONS_URL}/notifications`);
    res.status(r.status).set('content-type', r.headers.get('content-type') || 'application/json');
    res.send(await r.text());
  } catch (err) {
    res.status(502).json({ error: 'upstream unavailable', detail: err.message });
  }
});

// Static control dashboard (served last so /api/* wins).
app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => log.info('api-gateway listening', { port: PORT, dashboard: '/', docs: '/api-docs' }));
