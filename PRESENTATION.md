# Presenting the Project to Your Professor

A step-by-step script for a ~10 minute live demo. Follow it top to bottom.

---

## 0. Before the presentation (do this ~15 min early)

1. Open Docker Desktop → Settings → Resources → give it **at least 6 GB RAM**.
2. In a terminal, from the project folder:
   ```bash
   docker compose up -d --build
   ```
   First run pulls ThingsBoard (~1 GB) and builds the services — give it a few minutes.
3. Wait until everything is ready. Check:
   ```bash
   docker compose ps                       # all services "running"/"healthy"
   docker compose logs analytics-service | grep "ThingsBoard device ready"
   ```
   When you see three "ThingsBoard device ready" lines, provisioning is done.
4. Open these tabs in your browser:
   - **Control dashboard** → http://localhost:3000
   - **API docs (Swagger)** → http://localhost:3000/api-docs
   - **Email inbox (MailHog)** → http://localhost:8025
   - **ThingsBoard** → http://localhost:8080  (login `tenant@thingsboard.org` / `tenant`)
   - **Node-RED** → http://localhost:1880
   - **Fog RabbitMQ** → http://localhost:15672  (login `iot` / `iot`)
5. Log into the control dashboard as `manager` / `manager123` and confirm the pond cards show live numbers.

> `FEED_DEMO_INTERVAL_SEC=30` is already set in `.env`, so feeding happens every 30 s instead of at
> scheduled hours — you'll see the **Feeder** badge flip on its own during the demo, no waiting needed.

---

## 1. The 30-second story (say this first)

> "This is a smart water-quality system for fish farms. Sensors measure dissolved oxygen, temperature,
> and pH. Because low oxygen kills fish within minutes, I split the system into three layers:
> **IoT** devices, a **Fog** gateway at the farm that reacts instantly and works even offline, and a
> **Cloud** layer for dashboards, analytics, storage, and configuration. It's built as **microservices**
> that talk over **RabbitMQ**, with **Node-RED** simulating the sensors and **ThingsBoard** as the
> monitoring panel."

Point at the architecture diagram in the [README](README.md#architecture) while you say it.

---

## 2. Live demo (the important part)

### A. Live monitoring — "the system is running"
- Show the **control dashboard** (localhost:3000). Point out:
  - each pond's DO / temp / pH updating every few seconds,
  - the **aerator ON/OFF** badge,
  - the **health color** (green/amber/red),
  - the **service health pills** in the header (gateway/auth/config/dashboard all green),
  - the **dissolved-oxygen chart**.
- Switch to **ThingsBoard** → Devices → `P-01` → *Latest telemetry* to show the same data reached the
  professional IoT platform. Say: *"telemetry flows IoT → Fog → Cloud → ThingsBoard."*

### B. Automatic aeration control — "it reacts on its own, locally"
- Open **Node-RED** (localhost:1880) and click **"Force LOW DO (all ponds)"**.
- Back on the **dashboard**, within a few seconds the ponds turn **red**, aerator badges flip to **ON**,
  and the issue text shows "Low oxygen".
- Show the reaction in the logs:
  ```bash
  docker compose logs -f aeration-control   # "aerator state change … state ON reason DO_LOW"
  docker compose logs -f alert-service      # real email sent
  ```
- Say: *"this decision is made in the Fog layer, not the cloud — so it still happens if the internet is down."*
- Click **"Back to NORMAL DO"** in Node-RED → ponds go green, aerators turn **OFF** once DO recovers
  (that's the hysteresis: it doesn't flap).

### B2. Automated feeding — "the second Fog controller"
- Point at the **Feeder** badge on a pond card — it's already cycling to **FEEDING** every 30 seconds
  (the `FEED_DEMO_INTERVAL_SEC` demo setting) and showing "fed 100g" in the footer.
- Open **Node-RED** and click **"Force COLD water (all ponds)"**.
- Back on the dashboard, within ~30s the Feeder badge switches to **SKIPPED** (amber) with
  *"feeding skipped (water too cold)"*.
- Say: *"this is the same Fog pattern as aeration — a local rule (temperature < threshold) gates an
  actuator, no cloud round-trip needed."*
- Click **"Back to NORMAL temp"** → feeding resumes.

### B3. Notifications & real email — "the manager actually gets told"
- Point at the **Notifications** panel on the dashboard — it lists every critical alert and whether the
  email send succeeded (✓/✗).
- Trigger one: repeat **"Force LOW DO"** in Node-RED. Within a few seconds a **toast** pops up on the
  dashboard and a new row appears in the Notifications panel.
- Click **"📧 Email inbox"** in the header (or go to http://localhost:8025) — show the **actual email**
  that `alert-service` sent, with the pond, severity, and DO value in the body.
- Say: *"the email is real SMTP — I'm just routing it to a local mail-catcher (MailHog) instead of the
  real internet, so nothing leaves my machine, but the code path is production-real: swap the SMTP host
  for SendGrid or Gmail and it just works."*

### C. Change configuration — "managers control it remotely"
- On the dashboard, drag the **Min DO** slider up (e.g. to 6.0) and click **"Apply & push to Fog"**.
- Explain the path: *dashboard → API gateway → config-service → cloud RabbitMQ → config-sync → Fog gateway.*
- Show it landed:
  ```bash
  docker compose logs -f config-sync        # "applied config update to fog"
  ```
- The aerators now trip at the higher threshold — the Fog control logic uses the new value within ~10 s.

### D. Offline resilience — "the killer feature" (this is what earns marks)
- Say: *"Now I'll cut the internet between the farm and the cloud."*
  ```bash
  docker compose stop cloud-rabbitmq
  ```
- On the dashboard, ponds **keep updating** and aeration **keeps working** — the Fog layer is independent.
  ```bash
  docker compose logs -f config-sync        # telemetry is being buffered locally, not lost
  ```
- Bring the cloud back:
  ```bash
  docker compose start cloud-rabbitmq
  docker compose logs -f config-sync        # "flushed telemetry batch to cloud" — buffered data catches up
  ```
- Say: *"No data was lost. This is the whole point of Fog computing for unreliable rural connectivity."*

### E. API + documentation — "it's a real, documented API"
- Open **Swagger** (localhost:3000/api-docs). Show the endpoints, click **Authorize**, paste a token
  (get one from the dashboard login or `POST /api/auth/login`), and run `GET /api/dashboard/status`
  live from the docs page.
- Mention **RBAC**: only `manager`/`owner` can change thresholds; JWT is validated at the gateway.

### F. (Optional) Message plumbing
- Open **RabbitMQ management** (localhost:15672) → Queues, to show real messages flowing through
  `amq.topic` — proof the microservices are decoupled via async messaging.

---

## 3. Questions the professor might ask (cheat sheet)

**Why Fog computing / why not do everything in the cloud?**
Life-critical control (oxygen) needs millisecond-to-second local reaction and must survive internet
outages. The Fog gateway runs the control microservices next to the ponds; the cloud handles the
non-urgent work (history, analytics, dashboards).

**Where do you use synchronous vs asynchronous communication?**
- *Synchronous* (HTTP/REST through the API gateway): login, reading dashboards, changing config —
  the user needs an immediate response.
- *Asynchronous* (RabbitMQ topics): sensor telemetry, actuator events, alerts, and Fog↔Cloud sync —
  this decouples services so they don't depend on each other being online.

**Why two RabbitMQ brokers?**
One models the farm (Fog), one models the datacenter (Cloud). The `config-sync` service is the only
bridge, which is exactly why stopping the cloud broker cleanly demonstrates offline buffering.

**How does Node-RED (MQTT) talk to Node.js services (AMQP)?**
RabbitMQ's MQTT plugin maps MQTT topics onto the `amq.topic` exchange, so an MQTT publish
`fog/P-01/sensors/telemetry` is consumed as the AMQP routing key `fog.P-01.sensors.telemetry`.

**How would this scale to many farms / real hardware?**
Each farm runs its own Fog stack (Docker Compose today, Kubernetes at scale). Replace the Node-RED
simulator with real sensor gateways publishing the same MQTT topics — nothing else changes. The cloud
services scale horizontally behind the API gateway; InfluxDB stores time-series at volume.

**What are the microservices?** (there are 10 + Node-RED — see the table in the [README](README.md#microservices))
Fog: sensor-ingestion, aeration-control, automated-feeding, config-sync.
Cloud: analytics, auth, config, dashboard, alert, api-gateway.

**How does notification delivery work?**
`analytics-service` (Cloud) checks every batch against `DO_MIN` and publishes to
`cloud/system/alerts/critical` when oxygen is dangerously low. `alert-service` consumes that topic and
sends a **real SMTP email** to MailHog. It also keeps an in-memory history exposed over HTTP
(`GET /notifications`, proxied through the API gateway), which is what powers the dashboard's toast +
notification panel.

**How is telemetry stored?**
InfluxDB (time-series) for history/charts; PostgreSQL for users/roles/thresholds and the Fog gateway's
local buffer + cached config.

---

## 4. If something goes wrong live
- A pond card shows "No data": the simulator or a Fog service is still starting — wait 10 s.
- Dashboard won't load: `docker compose restart api-gateway`.
- ThingsBoard tab errors: it's the slowest to boot; the rest of the demo works without it.
- Reset everything to a clean state: `docker compose down -v && docker compose up -d --build`.
