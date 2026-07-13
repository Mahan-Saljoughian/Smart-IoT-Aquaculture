'use strict';

/**
 * Shared utilities for every aquaculture microservice.
 *  - logger(name)      : tiny structured JSON logger
 *  - sleep(ms)
 *  - connectAmq wp(url)  : robust AMQP connection with retry + auto-reconnect
 *  - topicToRoutingKey / routingKeyToTopic : MQTT <-> AMQP topic mapping
 *  - pgPool(connString): pg Pool with a small connect-retry wrapper
 *  - influxClient(...)  : lazy InfluxDB client (dep only where used)
 */

const amqp = require('amqplib');

// ── logging ───────────────────────────────────────────────────────────
function logger(name) {
  const emit = (level, msg, extra) => {
    const line = { t: new Date().toISOString(), level, svc: name, msg };
    if (extra) Object.assign(line, extra);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(line));
  };
  return {
    info: (msg, extra) => emit('info', msg, extra),
    warn: (msg, extra) => emit('warn', msg, extra),
    error: (msg, extra) => emit('error', msg, extra),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── topic mapping (RabbitMQ maps MQTT `/` to AMQP `.`) ─────────────────
const topicToRoutingKey = (t) => t.replace(/\//g, '.');
const routingKeyToTopic = (k) => k.replace(/\./g, '/');

// ── AMQP with retry + auto-reconnect ──────────────────────────────────
/**
 * Connect to RabbitMQ, retrying until it is reachable. Returns { conn, channel }.
 * On unexpected close it invokes onReconnect() (if provided) after re-establishing,
 * so callers can re-declare queues/bindings and resume consuming.
 */
async function connectAmqp(url, { name = 'amqp', log = logger(name), onReconnect } = {}) {
  let conn;
  for (let attempt = 1; ; attempt++) {
    try {
      conn = await amqp.connect(url);
      break;
    } catch (err) {
      const wait = Math.min(1000 * attempt, 10000);
      log.warn('amqp connect failed, retrying', { url: safeUrl(url), attempt, wait, err: err.message });
      await sleep(wait);
    }
  }
  const channel = await conn.createChannel();
  log.info('amqp connected', { url: safeUrl(url) });

  conn.on('error', (err) => log.error('amqp connection error', { err: err.message }));
  conn.on('close', async () => {
    log.warn('amqp connection closed, reconnecting in 2s');
    await sleep(2000);
    try {
      const next = await connectAmqp(url, { name, log, onReconnect });
      if (onReconnect) await onReconnect(next.channel, next.conn);
    } catch (err) {
      log.error('amqp reconnect failed', { err: err.message });
    }
  });

  return { conn, channel };
}

function safeUrl(url) {
  return String(url).replace(/\/\/[^@]*@/, '//***@');
}

// ── Postgres ──────────────────────────────────────────────────────────
/**
 * Create a pg Pool and wait until the server accepts a connection.
 */
async function pgPool(connString, { name = 'pg', log = logger(name) } = {}) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: connString });
  for (let attempt = 1; ; attempt++) {
    try {
      const c = await pool.connect();
      c.release();
      log.info('postgres connected', { db: safeUrl(connString) });
      return pool;
    } catch (err) {
      const wait = Math.min(1000 * attempt, 10000);
      log.warn('postgres connect failed, retrying', { attempt, wait, err: err.message });
      await sleep(wait);
    }
  }
}

// ── InfluxDB (lazy: dependency only required where actually used) ──────
function influxClient({ url, token, org, bucket }) {
  const { InfluxDB, Point } = require('@influxdata/influxdb-client');
  const client = new InfluxDB({ url, token });
  return {
    Point,
    writeApi: () => client.getWriteApi(org, bucket, 'ms'),
    queryApi: () => client.getQueryApi(org),
  };
}

module.exports = {
  logger,
  sleep,
  topicToRoutingKey,
  routingKeyToTopic,
  connectAmqp,
  pgPool,
  influxClient,
  safeUrl,
};
