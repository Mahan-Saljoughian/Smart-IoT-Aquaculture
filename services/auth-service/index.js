'use strict';

/**
 * Authentication & Identity Service (Cloud layer)
 * -----------------------------------------------
 * POST /login   { username, password } -> { token, role }
 * GET  /verify  (Authorization: Bearer <jwt>) -> decoded claims
 * Seeds a few default users (with bcrypt-hashed passwords) on first start.
 */

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { logger, pgPool } = require('@aqua/common');

const log = logger('auth-service');
const PORT = Number(process.env.AUTH_PORT) || 4001;
const APP_PG = process.env.APP_PG_URL;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '8h';

// username, password, role, full name
const DEFAULT_USERS = [
  ['admin', 'admin123', 'owner', 'Farm Owner'],
  ['manager', 'manager123', 'manager', 'Farm Manager'],
  ['worker', 'worker123', 'worker', 'Farm Worker'],
  ['tech', 'tech123', 'technician', 'Field Technician'],
];

let pg;

async function seedUsers() {
  const { rows } = await pg.query('SELECT COUNT(*)::int AS n FROM users');
  if (rows[0].n > 0) return;
  for (const [username, password, role, fullName] of DEFAULT_USERS) {
    const hash = await bcrypt.hash(password, 10);
    await pg.query(
      `INSERT INTO users (username, password_hash, role, full_name)
       VALUES ($1, $2, $3, $4) ON CONFLICT (username) DO NOTHING`,
      [username, hash, role, fullName]
    );
  }
  log.info('seeded default users', { count: DEFAULT_USERS.length });
}

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'auth-service' }));

app.post('/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });
  try {
    const { rows } = await pg.query(
      'SELECT username, password_hash, role, full_name FROM users WHERE username = $1',
      [username]
    );
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'invalid credentials' });
    }
    const token = jwt.sign(
      { sub: user.username, role: user.role, name: user.full_name },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );
    res.json({ token, role: user.role, name: user.full_name });
  } catch (err) {
    log.error('login failed', { err: err.message });
    res.status(500).json({ error: 'internal error' });
  }
});

app.get('/verify', (req, res) => {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'missing token' });
  try {
    const claims = jwt.verify(token, JWT_SECRET);
    res.json({ valid: true, claims });
  } catch {
    res.status(401).json({ valid: false, error: 'invalid or expired token' });
  }
});

async function main() {
  pg = await pgPool(APP_PG, { name: 'auth-service' });
  await pg.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      full_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await seedUsers();
  app.listen(PORT, () => log.info('auth-service listening', { port: PORT }));
}

main().catch((err) => {
  log.error('fatal', { err: err.message });
  process.exit(1);
});
