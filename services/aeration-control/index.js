'use strict';

/**
 * Aeration Control Service (Fog layer)
 * ------------------------------------
 * Subscribes to clean telemetry and drives the aerator relay per pond using
 * hysteresis so it does not flap:
 *   - aerator OFF and DO <  min_do   -> turn ON  (reason DO_LOW)
 *   - aerator ON  and DO >= do_safe  -> turn OFF (reason DO_RECOVERED)
 *
 * Publishes status to  fog/{pond_id}/actuators/aerator/status  and persists
 * the latest state to fogdb.aerator_status. Thresholds come from fogdb.fog_config
 * (kept fresh by the config-sync service), so this keeps working while offline.
 */

const { logger, connectAmqp, pgPool, sleep } = require('@aqua/common');

const log = logger('aeration-control');
const EX = process.env.TOPIC_EXCHANGE || 'amq.topic';
const FOG_AMQP = process.env.FOG_AMQP_URL;
const FOG_PG = process.env.FOG_PG_URL;
const FARM_ID = process.env.FARM_ID || 'farm_1';

const QUEUE = 'fog.aeration-control';
const BIND_CLEAN = 'fog.*.sensors.telemetry.clean';

let pg;
let cfg = {
  min_do: Number(process.env.DO_MIN) || 4.5,
  do_safe: Number(process.env.DO_SAFE) || 6.0,
};
const aerator = new Map(); // pond_id -> 'ON' | 'OFF'

async function loadConfig() {
  try {
    const { rows } = await pg.query(
      'SELECT min_do, do_safe FROM fog_config WHERE farm_id = $1',
      [FARM_ID]
    );
    if (rows[0]) {
      cfg = { min_do: Number(rows[0].min_do), do_safe: Number(rows[0].do_safe) };
    }
  } catch (err) {
    log.warn('config refresh failed, keeping current', { err: err.message });
  }
}

async function loadInitialState() {
  try {
    const { rows } = await pg.query('SELECT pond_id, state FROM aerator_status');
    for (const r of rows) aerator.set(r.pond_id, r.state);
  } catch (err) {
    log.warn('could not load initial aerator state', { err: err.message });
  }
}

async function setState(channel, pondId, state, reason, triggerValue) {
  aerator.set(pondId, state);
  await pg.query(
    `INSERT INTO aerator_status (pond_id, state, reason, trigger_value, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (pond_id) DO UPDATE
       SET state = EXCLUDED.state, reason = EXCLUDED.reason,
           trigger_value = EXCLUDED.trigger_value, updated_at = now()`,
    [pondId, state, reason, triggerValue]
  );
  const event = { state, reason, trigger_value: triggerValue };
  const rk = `fog.${pondId}.actuators.aerator.status`;
  channel.publish(EX, rk, Buffer.from(JSON.stringify(event)), { contentType: 'application/json' });
  log.info('aerator state change', { pond_id: pondId, ...event, min_do: cfg.min_do, do_safe: cfg.do_safe });
}

async function handle(channel, msg) {
  if (!msg) return;
  try {
    const t = JSON.parse(msg.content.toString());
    const pondId = t.pond_id;
    const doVal = Number(t.sensors.do_mg_l);
    const current = aerator.get(pondId) || 'OFF';

    if (current === 'OFF' && doVal < cfg.min_do) {
      await setState(channel, pondId, 'ON', 'DO_LOW', doVal);
    } else if (current === 'ON' && doVal >= cfg.do_safe) {
      await setState(channel, pondId, 'OFF', 'DO_RECOVERED', doVal);
    }
    channel.ack(msg);
  } catch (err) {
    log.error('failed to process telemetry', { err: err.message });
    channel.ack(msg);
  }
}

async function setup(channel) {
  await channel.assertExchange(EX, 'topic', { durable: true });
  await channel.assertQueue(QUEUE, { durable: true });
  await channel.bindQueue(QUEUE, EX, BIND_CLEAN);
  await channel.prefetch(20);
  await channel.consume(QUEUE, (msg) => handle(channel, msg), { noAck: false });
  log.info('subscribed to clean telemetry', { binding: BIND_CLEAN });
}

async function main() {
  pg = await pgPool(FOG_PG, { name: 'aeration-control' });
  await loadInitialState();
  await loadConfig();
  const { channel } = await connectAmqp(FOG_AMQP, { name: 'aeration-control', onReconnect: setup });
  await setup(channel);

  // Refresh thresholds from the local config cache every 10s.
  (async () => {
    for (;;) {
      await sleep(10000);
      await loadConfig();
    }
  })();

  log.info('aeration-control up', { min_do: cfg.min_do, do_safe: cfg.do_safe });
}

main().catch((err) => {
  log.error('fatal', { err: err.message });
  process.exit(1);
});
