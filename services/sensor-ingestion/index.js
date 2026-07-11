'use strict';

/**
 * Sensor Ingestion Service (Fog layer)
 * ------------------------------------
 * - Subscribes to raw sensor telemetry:   fog/{pond_id}/sensors/telemetry
 * - Validates + normalizes to standard JSON
 * - Persists the latest reading per pond into fogdb.latest_readings
 * - Republishes CLEAN telemetry:          fog/{pond_id}/sensors/telemetry/clean
 *   (downstream services consume the clean stream, so only validated data flows on.)
 */

const { logger, connectAmqp, pgPool } = require('@aqua/common');

const log = logger('sensor-ingestion');
const EX = process.env.TOPIC_EXCHANGE || 'amq.topic';
const FOG_AMQP = process.env.FOG_AMQP_URL;
const FOG_PG = process.env.FOG_PG_URL;

const QUEUE = 'fog.sensor-ingestion';
const BIND_RAW = 'fog.*.sensors.telemetry'; // matches raw only, not *.clean (different length)

let pg;

function isValid(t) {
  return (
    t &&
    typeof t.pond_id === 'string' &&
    t.sensors &&
    Number.isFinite(Number(t.sensors.do_mg_l)) &&
    Number.isFinite(Number(t.sensors.temp_c)) &&
    Number.isFinite(Number(t.sensors.ph))
  );
}

async function handle(channel, msg) {
  if (!msg) return;
  try {
    const raw = JSON.parse(msg.content.toString());
    if (!isValid(raw)) {
      log.warn('dropping invalid telemetry', { body: msg.content.toString().slice(0, 120) });
      return channel.ack(msg);
    }

    const pondId = raw.pond_id;
    const clean = {
      pond_id: pondId,
      timestamp: Number.isFinite(Number(raw.timestamp)) ? Number(raw.timestamp) : Math.floor(Date.now() / 1000),
      sensors: {
        do_mg_l: Number(raw.sensors.do_mg_l),
        temp_c: Number(raw.sensors.temp_c),
        ph: Number(raw.sensors.ph),
      },
    };

    await pg.query(
      `INSERT INTO latest_readings (pond_id, do_mg_l, temp_c, ph, ts)
       VALUES ($1, $2, $3, $4, to_timestamp($5))
       ON CONFLICT (pond_id) DO UPDATE
         SET do_mg_l = EXCLUDED.do_mg_l,
             temp_c  = EXCLUDED.temp_c,
             ph      = EXCLUDED.ph,
             ts      = EXCLUDED.ts`,
      [pondId, clean.sensors.do_mg_l, clean.sensors.temp_c, clean.sensors.ph, clean.timestamp]
    );

    const rk = `fog.${pondId}.sensors.telemetry.clean`;
    channel.publish(EX, rk, Buffer.from(JSON.stringify(clean)), {
      contentType: 'application/json',
    });

    channel.ack(msg);
  } catch (err) {
    // Ack anyway so a malformed message doesn't get redelivered forever.
    log.error('failed to process telemetry', { err: err.message });
    channel.ack(msg);
  }
}

async function setup(channel) {
  await channel.assertExchange(EX, 'topic', { durable: true });
  await channel.assertQueue(QUEUE, { durable: true });
  await channel.bindQueue(QUEUE, EX, BIND_RAW);
  await channel.prefetch(50);
  await channel.consume(QUEUE, (msg) => handle(channel, msg), { noAck: false });
  log.info('subscribed to raw telemetry', { binding: BIND_RAW });
}

async function main() {
  pg = await pgPool(FOG_PG, { name: 'sensor-ingestion' });
  const { channel } = await connectAmqp(FOG_AMQP, { name: 'sensor-ingestion', onReconnect: setup });
  await setup(channel);
  log.info('sensor-ingestion up');
}

main().catch((err) => {
  log.error('fatal', { err: err.message });
  process.exit(1);
});
