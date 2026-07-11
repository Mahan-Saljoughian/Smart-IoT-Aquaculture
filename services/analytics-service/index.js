'use strict';

/**
 * Time-Series Storage & Analytics Service (Cloud layer)
 * -----------------------------------------------------
 * - Consumes telemetry batches: cloud/{farm_id}/telemetry/batch
 * - Stores every reading in InfluxDB (measurement `water_quality`)
 * - Bridges each reading to ThingsBoard (device telemetry) for the admin panel
 * - Raises a critical alert (cloud/system/alerts/critical) on low dissolved
 *   oxygen, throttled per pond, for the alert-service to notify on.
 */

const { logger, connectAmqp, influxClient, sleep } = require('@aqua/common');
const { provisionPonds } = require('./provision');

const log = logger('analytics-service');
const EX = process.env.TOPIC_EXCHANGE || 'amq.topic';
const CLOUD_AMQP = process.env.CLOUD_AMQP_URL;
const FARM_ID = process.env.FARM_ID || 'farm_1';
const PONDS = (process.env.POND_IDS || 'P-01,P-02,P-03').split(',').map((s) => s.trim());
const TB_URL = process.env.TB_URL;
const DO_MIN = Number(process.env.DO_MIN) || 4.5;

const QUEUE = 'cloud.analytics';
const BIND_BATCH = `cloud.${FARM_ID}.telemetry.batch`;

const influx = influxClient({
  url: process.env.INFLUX_URL,
  token: process.env.INFLUX_TOKEN,
  org: process.env.INFLUX_ORG,
  bucket: process.env.INFLUX_BUCKET,
});
const writeApi = influx.writeApi();

let tokens = {};
let tokensReady = false;
let consuming = false;
const lastAlertAt = new Map();

function writeInflux(t) {
  const p = new influx.Point('water_quality')
    .tag('pond_id', t.pond_id)
    .tag('farm_id', FARM_ID)
    .floatField('do_mg_l', Number(t.sensors.do_mg_l))
    .floatField('temp_c', Number(t.sensors.temp_c))
    .floatField('ph', Number(t.sensors.ph))
    .timestamp(new Date(Number(t.timestamp) * 1000));
  writeApi.writePoint(p);
}

async function toThingsboard(t) {
  const token = tokens[t.pond_id];
  if (!token) return;
  try {
    const body = {
      ts: Number(t.timestamp) * 1000,
      values: {
        do_mg_l: Number(t.sensors.do_mg_l),
        temp_c: Number(t.sensors.temp_c),
        ph: Number(t.sensors.ph),
      },
    };
    const res = await fetch(`${TB_URL}/api/v1/${token}/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) log.warn('ThingsBoard telemetry post failed', { pond: t.pond_id, status: res.status });
  } catch (err) {
    log.warn('ThingsBoard bridge error', { pond: t.pond_id, err: err.message });
  }
}

function maybeAlert(channel, t) {
  const doVal = Number(t.sensors.do_mg_l);
  if (doVal >= DO_MIN) return;
  const now = Date.now();
  if (now - (lastAlertAt.get(t.pond_id) || 0) < 60000) return; // throttle 1/min per pond
  lastAlertAt.set(t.pond_id, now);
  const alert = {
    severity: doVal < DO_MIN - 1 ? 'CRITICAL' : 'HIGH',
    message: `Pond ${t.pond_id}: Low dissolved oxygen (${doVal} mg/L, min ${DO_MIN})`,
    pond_id: t.pond_id,
    do_mg_l: doVal,
    timestamp: Math.floor(now / 1000),
  };
  channel.publish(EX, 'cloud.system.alerts.critical', Buffer.from(JSON.stringify(alert)), {
    contentType: 'application/json',
  });
  log.warn('raised critical alert', alert);
}

async function handle(channel, msg) {
  if (!msg) return;
  try {
    const batch = JSON.parse(msg.content.toString());
    const list = Array.isArray(batch) ? batch : [batch];
    for (const t of list) {
      if (!t || !t.sensors) continue;
      writeInflux(t);
      await toThingsboard(t);
      maybeAlert(channel, t);
    }
    await writeApi.flush();
    channel.ack(msg);
    log.info('processed telemetry batch', { count: list.length });
  } catch (err) {
    log.error('failed to process batch', { err: err.message });
    channel.ack(msg);
  }
}

let channelRef;

// NOTE: setup() runs once at startup AND again on every broker reconnect
// (connectAmqp's onReconnect), each time with a brand-new channel object.
// So startConsuming must be re-invoked unconditionally whenever tokens are
// ready — a channel-scoped `consuming` flag would (and previously did)
// permanently stop consumption after the first reconnect.
async function setup(channel) {
  channelRef = channel;
  await channel.assertExchange(EX, 'topic', { durable: true });
  await channel.assertQueue(QUEUE, { durable: true });
  await channel.bindQueue(QUEUE, EX, BIND_BATCH);
  log.info('queue bound (messages will buffer until consuming)', { binding: BIND_BATCH });
  if (tokensReady) await startConsuming(channel);
}

async function startConsuming(channel) {
  consuming = true;
  await channel.prefetch(10);
  await channel.consume(QUEUE, (msg) => handle(channel, msg), { noAck: false });
  log.info('consuming telemetry batches');
}

async function main() {
  const { channel } = await connectAmqp(CLOUD_AMQP, { name: 'analytics-service', onReconnect: setup });
  await setup(channel); // bind first so no messages are lost while TB provisions

  // Provision ThingsBoard devices (retries until TB is up), then start consuming.
  tokens = await provisionPonds(PONDS);
  tokensReady = true;
  startConsuming(channelRef);

  log.info('analytics-service up');
}

main().catch((err) => {
  log.error('fatal', { err: err.message });
  process.exit(1);
});
