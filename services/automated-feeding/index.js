'use strict';

/**
 * Automated Feeding Service (Fog layer)
 * -------------------------------------
 * Runs on a schedule and activates the feeder for each pond, but skips feeding
 * when the water temperature is below feed_temp_min (cold fish don't eat).
 *
 * Schedule source: fogdb.feeding_schedule (hours[] + amount_g per pond)
 * Temperature source: fogdb.latest_readings (written by sensor-ingestion)
 * Threshold source: fogdb.fog_config.feed_temp_min
 *
 * Publishes feeder events to fog/{pond_id}/actuators/feeder/status.
 *
 * Demo helper: set FEED_DEMO_INTERVAL_SEC to feed every N seconds regardless of
 * the hour, so feeding is observable without waiting for a scheduled hour.
 */

const { logger, connectAmqp, pgPool, sleep } = require('@aqua/common');

const log = logger('automated-feeding');
const EX = process.env.TOPIC_EXCHANGE || 'amq.topic';
const FOG_AMQP = process.env.FOG_AMQP_URL;
const FOG_PG = process.env.FOG_PG_URL;
const FARM_ID = process.env.FARM_ID || 'farm_1';
const DEMO_INTERVAL = Number(process.env.FEED_DEMO_INTERVAL_SEC) || 0;

let pg;
let channel;
let feedTempMin = Number(process.env.FEED_TEMP_MIN) || 15;
const lastFedKey = new Map(); // pond_id -> string marker (hour bucket or demo timestamp)

async function loadConfig() {
  try {
    const { rows } = await pg.query(
      'SELECT feed_temp_min FROM fog_config WHERE farm_id = $1',
      [FARM_ID]
    );
    if (rows[0]) feedTempMin = Number(rows[0].feed_temp_min);
  } catch (err) {
    log.warn('config refresh failed', { err: err.message });
  }
}

function shouldFeed(pond, now) {
  if (DEMO_INTERVAL > 0) {
    const bucket = Math.floor(Date.now() / 1000 / DEMO_INTERVAL);
    const key = `demo-${bucket}`;
    if (lastFedKey.get(pond.pond_id) === key) return null;
    return key;
  }
  const hour = now.getHours();
  const hours = pond.hours || [];
  if (!hours.includes(hour)) return null;
  const key = `${now.toISOString().slice(0, 13)}`; // YYYY-MM-DDTHH bucket
  if (lastFedKey.get(pond.pond_id) === key) return null;
  return key;
}

async function publishFeeder(pondId, event) {
  const rk = `fog.${pondId}.actuators.feeder.status`;
  channel.publish(EX, rk, Buffer.from(JSON.stringify(event)), { contentType: 'application/json' });
  await pg.query(
    `INSERT INTO feeder_status (pond_id, state, reason, amount_g, temp_c, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (pond_id) DO UPDATE
       SET state = EXCLUDED.state, reason = EXCLUDED.reason,
           amount_g = EXCLUDED.amount_g, temp_c = EXCLUDED.temp_c, updated_at = now()`,
    [pondId, event.state, event.reason || null, event.amount_g || null, event.temp_c ?? null]
  );
}

async function tick() {
  const now = new Date();
  const { rows: ponds } = await pg.query('SELECT pond_id, hours, amount_g FROM feeding_schedule');
  for (const pond of ponds) {
    const key = shouldFeed(pond, now);
    if (!key) continue;

    // Read latest water temperature for this pond.
    const { rows } = await pg.query('SELECT temp_c FROM latest_readings WHERE pond_id = $1', [pond.pond_id]);
    const temp = rows[0] ? Number(rows[0].temp_c) : null;

    if (temp === null) {
      log.warn('no temperature yet, skipping feed', { pond_id: pond.pond_id });
      continue;
    }

    if (temp < feedTempMin) {
      lastFedKey.set(pond.pond_id, key); // don't retry this bucket
      await publishFeeder(pond.pond_id, { state: 'SKIPPED', reason: 'TEMP_LOW', temp_c: temp, feed_temp_min: feedTempMin });
      log.info('feeding skipped (too cold)', { pond_id: pond.pond_id, temp_c: temp, feed_temp_min: feedTempMin });
      continue;
    }

    lastFedKey.set(pond.pond_id, key);
    await publishFeeder(pond.pond_id, { state: 'FEEDING', amount_g: pond.amount_g, temp_c: temp });
    log.info('feeding pond', { pond_id: pond.pond_id, amount_g: pond.amount_g, temp_c: temp });
  }
}

async function setup(ch) {
  channel = ch;
  await channel.assertExchange(EX, 'topic', { durable: true });
  log.info('feeder ready', {
    mode: DEMO_INTERVAL > 0 ? `demo every ${DEMO_INTERVAL}s` : 'scheduled hours',
    feed_temp_min: feedTempMin,
  });
}

async function main() {
  pg = await pgPool(FOG_PG, { name: 'automated-feeding' });
  await pg.query(`
    CREATE TABLE IF NOT EXISTS feeder_status (
      pond_id TEXT PRIMARY KEY,
      state TEXT NOT NULL DEFAULT 'IDLE',
      reason TEXT,
      amount_g INTEGER,
      temp_c NUMERIC,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  await loadConfig();
  const conn = await connectAmqp(FOG_AMQP, { name: 'automated-feeding', onReconnect: setup });
  await setup(conn.channel);

  for (;;) {
    await sleep(DEMO_INTERVAL > 0 ? Math.min(DEMO_INTERVAL, 15) * 1000 : 30000);
    await loadConfig();
    try {
      await tick();
    } catch (err) {
      log.error('feed tick failed', { err: err.message });
    }
  }
}

main().catch((err) => {
  log.error('fatal', { err: err.message });
  process.exit(1);
});
