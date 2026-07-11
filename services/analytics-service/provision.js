'use strict';

/**
 * ThingsBoard provisioning helper.
 * Logs into ThingsBoard as the tenant, ensures one device per pond exists, and
 * returns a map of pond_id -> device access token (used to push telemetry).
 * Retries login until ThingsBoard has finished starting.
 */

const { logger, sleep } = require('@aqua/common');

const log = logger('tb-provision');
const TB_URL = process.env.TB_URL;
const USER = process.env.TB_TENANT_USER;
const PASS = process.env.TB_TENANT_PASS;

async function login() {
  const res = await fetch(`${TB_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  if (!res.ok) throw new Error(`login HTTP ${res.status}`);
  const j = await res.json();
  return j.token;
}

async function findDevice(jwt, name) {
  const res = await fetch(
    `${TB_URL}/api/tenant/devices?deviceName=${encodeURIComponent(name)}`,
    { headers: { 'X-Authorization': `Bearer ${jwt}` } }
  );
  if (res.status === 200) return res.json();
  return null; // 404 when not found
}

async function createDevice(jwt, name) {
  const res = await fetch(`${TB_URL}/api/device`, {
    method: 'POST',
    headers: { 'X-Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, type: 'aqua-pond', label: `Fish pond ${name}` }),
  });
  if (!res.ok) throw new Error(`create device ${name}: HTTP ${res.status}`);
  return res.json();
}

async function getAccessToken(jwt, deviceId) {
  const res = await fetch(`${TB_URL}/api/device/${deviceId}/credentials`, {
    headers: { 'X-Authorization': `Bearer ${jwt}` },
  });
  if (!res.ok) throw new Error(`get credentials: HTTP ${res.status}`);
  const j = await res.json();
  return j.credentialsId;
}

async function provisionPonds(ponds) {
  let jwt;
  for (let attempt = 1; ; attempt++) {
    try {
      jwt = await login();
      break;
    } catch (err) {
      const wait = Math.min(2000 * attempt, 15000);
      log.warn('ThingsBoard not ready, retrying login', { attempt, wait, err: err.message });
      await sleep(wait);
    }
  }
  log.info('logged in to ThingsBoard');

  const tokens = {};
  for (const pond of ponds) {
    let device = await findDevice(jwt, pond);
    if (!device || !device.id) device = await createDevice(jwt, pond);
    const deviceId = device.id.id;
    tokens[pond] = await getAccessToken(jwt, deviceId);
    log.info('ThingsBoard device ready', { pond, deviceId });
  }
  return tokens;
}

module.exports = { provisionPonds };
