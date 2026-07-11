'use strict';

/**
 * State & Config Sync Service (the single Fog <-> Cloud link)
 * ----------------------------------------------------------
 * FOG side  : subscribes to clean telemetry, durably buffers every reading in
 *             fogdb.telemetry_buffer.
 * FLUSH loop: batches buffered telemetry and publishes it to the CLOUD broker
 *             (cloud/{farm_id}/telemetry/batch). If the Cloud broker is
 *             unreachable, rows stay buffered and are retried later — this is
 *             what lets the Fog layer keep working through an internet outage.
 * CLOUD side: subscribes to cloud/{farm_id}/config/update, applies new
 *             thresholds to fogdb.fog_config, and mirrors the update onto the
 *             Fog broker for any interested Fog services.
 */

const { logger, connectAmqp, pgPool, sleep } = require('@aqua/common');

const log = logger('config-sync');
const EX = process.env.TOPIC_EXCHANGE || 'amq.topic';
const FOG_AMQP = process.env.FOG_AMQP_URL;
const CLOUD_AMQP = process.env.CLOUD_AMQP_URL;
const FOG_PG = process.env.FOG_PG_URL;
const FARM_ID = process.env.FARM_ID || 'farm_1';

const BATCH_LIMIT = 200;
const FLUSH_MS = 5000;

let pg;
let fogChannel = null;
let cloudChannel = null;

// ── FOG side: buffer incoming clean telemetry ──────────────────────────
async function onTelemetry(msg) {
  if (!msg) return;
  try {
    await pg.query('INSERT INTO telemetry_buffer (payload) VALUES ($1::jsonb)', [msg.content.toString()]);
    fogChannel.ack(msg);
  } catch (err) {
    log.error('buffer insert failed, requeueing', { err: err.message });
    fogChannel.nack(msg, false, true);
  }
}

async function setupFog(ch) {
  fogChannel = ch;
  await ch.assertExchange(EX, 'topic', { durable: true });
  await ch.assertQueue('fog.config-sync.telemetry', { durable: true });
  await ch.bindQueue('fog.config-sync.telemetry', EX, 'fog.*.sensors.telemetry.clean');
  await ch.prefetch(100);
  await ch.consume('fog.config-sync.telemetry', onTelemetry, { noAck: false });
  ch.on('close', () => { fogChannel = null; });
  log.info('fog side ready (buffering clean telemetry)');
}

// ── CLOUD side: apply config updates pushed from the Cloud ─────────────
async function onConfigUpdate(msg) {
  if (!msg) return;
  try {
    const cfg = JSON.parse(msg.content.toString());
    const t = cfg.thresholds || {};
    await pg.query(
      `UPDATE fog_config SET
         min_do        = COALESCE($2, min_do),
         do_safe       = COALESCE($3, do_safe),
         max_ph        = COALESCE($4, max_ph),
         feed_temp_min = COALESCE($5, feed_temp_min),
         config_version = COALESCE($6, config_version),
         updated_at = now()
       WHERE farm_id = $1`,
      [FARM_ID, t.min_do ?? null, t.do_safe ?? null, t.max_ph ?? null, t.feed_temp_min ?? null, cfg.config_version ?? null]
    );
    log.info('applied config update to fog', { config_version: cfg.config_version, thresholds: t });

    // Mirror onto the fog broker so any Fog service can react in real time.
    if (fogChannel) {
      fogChannel.publish(EX, `cloud.${FARM_ID}.config.update`, Buffer.from(JSON.stringify(cfg)), {
        contentType: 'application/json',
      });
    }
    cloudChannel.ack(msg);
  } catch (err) {
    log.error('failed to apply config update', { err: err.message });
    cloudChannel.ack(msg);
  }
}

async function setupCloud(ch) {
  cloudChannel = ch;
  await ch.assertExchange(EX, 'topic', { durable: true });
  await ch.assertQueue('fog.config-sync.config', { durable: true });
  await ch.bindQueue('fog.config-sync.config', EX, `cloud.${FARM_ID}.config.update`);
  await ch.consume('fog.config-sync.config', onConfigUpdate, { noAck: false });
  ch.on('close', () => { cloudChannel = null; });
  log.info('cloud side ready (listening for config updates)');
}

// ── FLUSH loop: buffered telemetry -> Cloud ────────────────────────────
async function flush() {
  if (!cloudChannel) return; // Cloud offline: leave everything buffered.
  const { rows } = await pg.query(
    'SELECT id, payload FROM telemetry_buffer ORDER BY id LIMIT $1',
    [BATCH_LIMIT]
  );
  if (rows.length === 0) return;

  const batch = rows.map((r) => r.payload); // jsonb -> JS objects
  const ok = cloudChannel.publish(
    EX,
    `cloud.${FARM_ID}.telemetry.batch`,
    Buffer.from(JSON.stringify(batch)),
    { contentType: 'application/json' }
  );
  if (ok === false) {
    log.warn('cloud broker backpressure, will retry');
    return;
  }
  const ids = rows.map((r) => r.id);
  await pg.query('DELETE FROM telemetry_buffer WHERE id = ANY($1::int[])', [ids]);
  log.info('flushed telemetry batch to cloud', { count: batch.length });
}

async function main() {
  pg = await pgPool(FOG_PG, { name: 'config-sync' });

  const fog = await connectAmqp(FOG_AMQP, { name: 'config-sync[fog]', onReconnect: setupFog });
  await setupFog(fog.channel);

  const cloud = await connectAmqp(CLOUD_AMQP, { name: 'config-sync[cloud]', onReconnect: setupCloud });
  await setupCloud(cloud.channel);

  for (;;) {
    try {
      await flush();
    } catch (err) {
      log.error('flush failed', { err: err.message });
    }
    await sleep(FLUSH_MS);
  }
}

main().catch((err) => {
  log.error('fatal', { err: err.message });
  process.exit(1);
});
