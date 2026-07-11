'use strict';

/**
 * Threshold & Configuration Service (Cloud layer)
 * -----------------------------------------------
 * GET  /thresholds/:farmId          -> current thresholds
 * PUT  /thresholds/:farmId          -> update thresholds, bump version, and push
 *                                       cloud/{farm_id}/config/update to the Fog
 *                                       layer via the cloud broker.
 * The Fog config-sync service applies the update to the Fog gateway.
 */

const express = require('express');
const { logger, connectAmqp, pgPool } = require('@aqua/common');

const log = logger('config-service');
const PORT = Number(process.env.CONFIG_PORT) || 4002;
const APP_PG = process.env.APP_PG_URL;
const CLOUD_AMQP = process.env.CLOUD_AMQP_URL;
const EX = process.env.TOPIC_EXCHANGE || 'amq.topic';

const FIELDS = ['min_do', 'do_safe', 'max_ph', 'feed_temp_min'];

let pg;
let channel;

function bumpVersion(v) {
  const m = /^v(\d+)$/.exec(v || 'v1');
  return m ? `v${Number(m[1]) + 1}` : 'v2';
}

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'config-service' }));

app.get('/thresholds/:farmId', async (req, res) => {
  try {
    const { rows } = await pg.query('SELECT * FROM thresholds WHERE farm_id = $1', [req.params.farmId]);
    if (!rows[0]) return res.status(404).json({ error: 'farm not found' });
    res.json(rows[0]);
  } catch (err) {
    log.error('get thresholds failed', { err: err.message });
    res.status(500).json({ error: 'internal error' });
  }
});

app.put('/thresholds/:farmId', async (req, res) => {
  const farmId = req.params.farmId;
  const updates = {};
  for (const f of FIELDS) {
    if (req.body[f] !== undefined) {
      const n = Number(req.body[f]);
      if (!Number.isFinite(n)) return res.status(400).json({ error: `${f} must be a number` });
      updates[f] = n;
    }
  }
  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: `provide at least one of: ${FIELDS.join(', ')}` });
  }

  try {
    const cur = await pg.query('SELECT * FROM thresholds WHERE farm_id = $1', [farmId]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'farm not found' });
    const next = { ...cur.rows[0], ...updates };
    const version = bumpVersion(cur.rows[0].config_version);

    const { rows } = await pg.query(
      `UPDATE thresholds SET min_do=$2, do_safe=$3, max_ph=$4, feed_temp_min=$5,
         config_version=$6, updated_at=now() WHERE farm_id=$1 RETURNING *`,
      [farmId, next.min_do, next.do_safe, next.max_ph, next.feed_temp_min, version]
    );

    // Push the new config down to the Fog layer.
    const event = {
      config_version: version,
      farm_id: farmId,
      thresholds: {
        min_do: Number(next.min_do),
        do_safe: Number(next.do_safe),
        max_ph: Number(next.max_ph),
        feed_temp_min: Number(next.feed_temp_min),
      },
    };
    if (channel) {
      channel.publish(EX, `cloud.${farmId}.config.update`, Buffer.from(JSON.stringify(event)), {
        contentType: 'application/json',
      });
      log.info('published config update', event);
    } else {
      log.warn('cloud broker not connected; config saved but not pushed');
    }

    res.json({ updated: rows[0], pushed: Boolean(channel) });
  } catch (err) {
    log.error('put thresholds failed', { err: err.message });
    res.status(500).json({ error: 'internal error' });
  }
});

async function setupAmqp(ch) {
  channel = ch;
  await ch.assertExchange(EX, 'topic', { durable: true });
  ch.on('close', () => { channel = null; });
  log.info('connected to cloud broker');
}

async function main() {
  pg = await pgPool(APP_PG, { name: 'config-service' });
  const conn = await connectAmqp(CLOUD_AMQP, { name: 'config-service', onReconnect: setupAmqp });
  await setupAmqp(conn.channel);
  app.listen(PORT, () => log.info('config-service listening', { port: PORT }));
}

main().catch((err) => {
  log.error('fatal', { err: err.message });
  process.exit(1);
});
