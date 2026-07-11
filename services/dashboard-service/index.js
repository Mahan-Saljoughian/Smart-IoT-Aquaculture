'use strict';

/**
 * Dashboard & Reporting Service (Cloud layer)
 * -------------------------------------------
 * GET /health
 * GET /overview                          -> latest reading per pond
 * GET /ponds/:pond/telemetry?range=24h   -> time series (do_mg_l, temp_c, ph)
 * Reads from InfluxDB and returns chart-ready JSON.
 */

const express = require('express');
const { logger, influxClient, pgPool } = require('@aqua/common');

const log = logger('dashboard-service');
const PORT = Number(process.env.DASHBOARD_PORT) || 4003;
const BUCKET = process.env.INFLUX_BUCKET || 'telemetry';
const FOG_PG = process.env.FOG_PG_URL;
const FARM_ID = process.env.FARM_ID || 'farm_1';

const influx = influxClient({
  url: process.env.INFLUX_URL,
  token: process.env.INFLUX_TOKEN,
  org: process.env.INFLUX_ORG,
  bucket: BUCKET,
});

const ALLOWED_RANGE = /^\d+[mhdw]$/; // e.g. 30m, 6h, 24h, 7d
const FIELDS = ['do_mg_l', 'temp_c', 'ph'];

let pg;

const app = express();

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'dashboard-service' }));

// Live farm status: current reading + aerator state + health per pond, straight
// from the Fog gateway's local DB (real-time, no InfluxDB round-trip).
app.get('/status', async (_req, res) => {
  try {
    const cfgRes = await pg.query('SELECT * FROM fog_config WHERE farm_id = $1', [FARM_ID]);
    const cfg = cfgRes.rows[0] || { min_do: 4.5, do_safe: 6.0, max_ph: 8.5, feed_temp_min: 15, config_version: 'v1' };
    const { rows } = await pg.query(`
      SELECT r.pond_id, r.do_mg_l, r.temp_c, r.ph, r.ts,
             COALESCE(a.state, 'OFF') AS aerator, a.reason AS aerator_reason,
             COALESCE(f.state, 'IDLE') AS feeder, f.reason AS feeder_reason,
             f.amount_g AS feeder_amount_g, f.updated_at AS feeder_ts
      FROM latest_readings r
      LEFT JOIN aerator_status a ON a.pond_id = r.pond_id
      LEFT JOIN feeder_status f ON f.pond_id = r.pond_id
      ORDER BY r.pond_id`);

    const now = Date.now();
    const ponds = rows.map((r) => {
      const issues = [];
      const doVal = Number(r.do_mg_l);
      const ph = Number(r.ph);
      if (doVal < Number(cfg.min_do)) issues.push(`Low oxygen (${doVal} < ${cfg.min_do})`);
      if (ph > Number(cfg.max_ph)) issues.push(`High pH (${ph} > ${cfg.max_ph})`);
      const ageSec = r.ts ? Math.round((now - new Date(r.ts).getTime()) / 1000) : null;
      const stale = ageSec !== null && ageSec > 30;
      let health = 'ok';
      if (issues.length) health = doVal < Number(cfg.min_do) ? 'critical' : 'warn';
      if (stale) health = 'stale';
      return {
        pond_id: r.pond_id,
        do_mg_l: doVal,
        temp_c: Number(r.temp_c),
        ph,
        aerator: r.aerator,
        aerator_reason: r.aerator_reason,
        feeder: r.feeder,
        feeder_reason: r.feeder_reason,
        feeder_amount_g: r.feeder_amount_g,
        feeder_ts: r.feeder_ts,
        health,
        issues,
        age_sec: ageSec,
        ts: r.ts,
      };
    });

    res.json({
      farm_id: FARM_ID,
      config_version: cfg.config_version,
      thresholds: {
        min_do: Number(cfg.min_do),
        do_safe: Number(cfg.do_safe),
        max_ph: Number(cfg.max_ph),
        feed_temp_min: Number(cfg.feed_temp_min),
      },
      ponds,
    });
  } catch (err) {
    log.error('status query failed', { err: err.message });
    res.status(500).json({ error: 'status failed', detail: err.message });
  }
});

app.get('/overview', async (_req, res) => {
  const flux = `from(bucket: "${BUCKET}")
    |> range(start: -1h)
    |> filter(fn: (r) => r._measurement == "water_quality")
    |> last()`;
  try {
    const rows = await influx.queryApi().collectRows(flux);
    const ponds = {};
    for (const r of rows) {
      const pid = r.pond_id;
      ponds[pid] = ponds[pid] || { pond_id: pid };
      ponds[pid][r._field] = r._value;
      ponds[pid].time = r._time;
    }
    res.json({ ponds: Object.values(ponds) });
  } catch (err) {
    log.error('overview query failed', { err: err.message });
    res.status(500).json({ error: 'query failed', detail: err.message });
  }
});

app.get('/ponds/:pond/telemetry', async (req, res) => {
  const pond = req.params.pond;
  const range = ALLOWED_RANGE.test(req.query.range || '') ? req.query.range : '24h';
  const flux = `from(bucket: "${BUCKET}")
    |> range(start: -${range})
    |> filter(fn: (r) => r._measurement == "water_quality" and r.pond_id == "${pond}")
    |> filter(fn: (r) => r._field == "do_mg_l" or r._field == "temp_c" or r._field == "ph")
    |> aggregateWindow(every: 5m, fn: mean, createEmpty: false)
    |> yield(name: "mean")`;
  try {
    const rows = await influx.queryApi().collectRows(flux);
    const series = {};
    for (const f of FIELDS) series[f] = [];
    for (const r of rows) {
      if (series[r._field]) series[r._field].push({ time: r._time, value: r._value });
    }
    res.json({ pond_id: pond, range, series });
  } catch (err) {
    log.error('telemetry query failed', { err: err.message });
    res.status(500).json({ error: 'query failed', detail: err.message });
  }
});

async function main() {
  pg = await pgPool(FOG_PG, { name: 'dashboard-service' });
  app.listen(PORT, () => log.info('dashboard-service listening', { port: PORT }));
}

main().catch((err) => {
  log.error('fatal', { err: err.message });
  process.exit(1);
});
