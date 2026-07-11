'use strict';

/**
 * Alert & Notification Service (Cloud layer)
 * ------------------------------------------
 * Consumes critical events (cloud/system/alerts/critical) and emails the
 * farm manager: REAL SMTP send to MailHog (a local mail-catcher). Nothing
 * leaves the machine, but the message is a genuine email you can open at
 * http://localhost:8025.
 * Also exposes a small HTTP API so the dashboard can show a notification
 * history / toast instead of only logging to the console:
 *   GET /health
 *   GET /notifications        -> last 50 notifications (newest first)
 */

const express = require('express');
const nodemailer = require('nodemailer');
const { logger, connectAmqp } = require('@aqua/common');

const log = logger('alert-service');
const EX = process.env.TOPIC_EXCHANGE || 'amq.topic';
const CLOUD_AMQP = process.env.CLOUD_AMQP_URL;
const PORT = Number(process.env.ALERT_PORT) || 4004;

const QUEUE = 'cloud.alerts';
const BIND = 'cloud.system.alerts.critical';

const MAILHOG_HOST = process.env.MAILHOG_HOST || 'mailhog';
const MAILHOG_PORT = Number(process.env.MAILHOG_SMTP_PORT) || 1025;
const EMAIL_FROM = process.env.ALERT_EMAIL_FROM || 'alerts@aqua.local';
const EMAIL_TO = process.env.ALERT_EMAIL_TO || 'manager@aqua.local';

const transporter = nodemailer.createTransport({
  host: MAILHOG_HOST,
  port: MAILHOG_PORT,
  secure: false,
  tls: { rejectUnauthorized: false },
});

const HISTORY_LIMIT = 50;
const history = []; // newest first

function remember(entry) {
  history.unshift(entry);
  if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT;
}

async function sendEmail(alert) {
  const subject = `[Aquaculture ${alert.severity}] ${alert.pond_id || 'Farm'} alert`;
  const html = `<h2>Aquaculture critical alert</h2>
    <p><b>Severity:</b> ${alert.severity}</p>
    <p><b>Message:</b> ${alert.message}</p>
    ${alert.pond_id ? `<p><b>Pond:</b> ${alert.pond_id}</p>` : ''}
    ${alert.do_mg_l != null ? `<p><b>Dissolved oxygen:</b> ${alert.do_mg_l} mg/L</p>` : ''}
    <p><b>Time:</b> ${new Date((alert.timestamp || Date.now() / 1000) * 1000).toISOString()}</p>`;
  try {
    await transporter.sendMail({ from: EMAIL_FROM, to: EMAIL_TO, subject, html });
    log.warn('✉️  EMAIL sent -> farm manager', { subject, to: EMAIL_TO });
    return { channel: 'email', ok: true, detail: subject };
  } catch (err) {
    log.error('email send failed (is MailHog up?)', { err: err.message });
    return { channel: 'email', ok: false, detail: err.message };
  }
}

async function handle(channel, msg) {
  if (!msg) return;
  try {
    const alert = JSON.parse(msg.content.toString());
    log.info('received critical alert', alert);
    const email = await sendEmail(alert);
    remember({ ...alert, received_at: new Date().toISOString(), notified: [email] });
    channel.ack(msg);
  } catch (err) {
    log.error('failed to process alert', { err: err.message });
    channel.ack(msg);
  }
}

async function setup(channel) {
  await channel.assertExchange(EX, 'topic', { durable: true });
  await channel.assertQueue(QUEUE, { durable: true });
  await channel.bindQueue(QUEUE, EX, BIND);
  await channel.consume(QUEUE, (msg) => handle(channel, msg), { noAck: false });
  log.info('subscribed to critical alerts', { binding: BIND });
}

const app = express();
app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'alert-service' }));
app.get('/notifications', (_req, res) => res.json({ notifications: history }));

async function main() {
  const { channel } = await connectAmqp(CLOUD_AMQP, { name: 'alert-service', onReconnect: setup });
  await setup(channel);
  app.listen(PORT, () => log.info('alert-service listening', { port: PORT, mailhog: `${MAILHOG_HOST}:${MAILHOG_PORT}` }));
}

main().catch((err) => {
  log.error('fatal', { err: err.message });
  process.exit(1);
});
