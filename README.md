# Smart IoT Aquaculture Monitoring & Control System

A cloud-computing course project: a **Smart IoT-Based Monitoring and Control System for
Aquaculture (fish) Farms** built on a 3-layer **IoT → Fog → Cloud** microservice architecture.

Sensors measure **dissolved oxygen (DO), temperature, and pH** in fish ponds. Low oxygen kills fish
fast, so time-critical control (aerators, feeding) runs **locally in the Fog layer and keeps working
even when the internet is down**. Management, analytics, dashboards, alerts, and configuration run in
the **Cloud layer**.

> Full requirement docs: [docs/Cloud-Computing.md](docs/Cloud-Computing.md) and
> [docs/microservices-project.md](docs/microservices-project.md).

## Architecture

```
IoT Layer          Fog Layer (local gateway)                Cloud Layer (remote)
─────────          ─────────────────────────                ────────────────────
 Node-RED  ─MQTT─►  fog-rabbitmq ─AMQP─► sensor-ingestion     cloud-rabbitmq ─► analytics ─► InfluxDB
 (sensor            (amq.topic)          aeration-control      (amq.topic)       └─bridge─► ThingsBoard
  simulator)                             automated-feeding                     ─► alert-service ─► Email (MailHog)
                                         config-sync ══════ Fog↔Cloud sync ══════╝
                                           │                 api-gateway ─► auth-service
                                         fog-postgres                     ─► config-service ─► (config.update ⤴)
                                         (buffer + config)                ─► dashboard-service ─► InfluxDB
                                                             app-postgres (users, roles, thresholds)
```

**Key idea:** `config-sync` is the *only* link between the Fog and Cloud brokers. Stop the cloud
broker and the Fog layer keeps monitoring + controlling locally while buffering data, then flushes
when the cloud returns.

### Tooling
- **Node-RED** — IoT layer: simulates the sensors, publishes MQTT telemetry.
- **RabbitMQ ×2** (fog + cloud) — messaging. The MQTT plugin lets Node-RED (MQTT) and the Node.js
  services (AMQP) interoperate through the `amq.topic` exchange.
- **ThingsBoard** — cloud admin panel: live dashboards, device management, alarms.
- **InfluxDB** — time-series telemetry storage.
- **PostgreSQL** — users/roles/thresholds (`appdb`) + Fog local buffer/config (`fogdb`).
- **MailHog** — local SMTP mail-catcher: `alert-service` sends **real email** here (nothing leaves
  the machine); view it at http://localhost:8025.
- **Node.js** — all 10 custom microservices.

## Microservices

| Service | Layer | Role |
|---|---|---|
| Node-RED | IoT | Sensor simulator (DO/temp/pH) → MQTT |
| `sensor-ingestion` | Fog | Validate/normalize raw telemetry → clean stream + latest reading |
| `aeration-control` | Fog | DO threshold + hysteresis → aerator ON/OFF |
| `automated-feeding` | Fog | Schedule + temperature gate → feeder |
| `config-sync` | Fog↔Cloud | Batch telemetry to cloud (buffer when offline); apply config to Fog |
| `analytics-service` | Cloud | Store to InfluxDB, bridge to ThingsBoard, raise critical alerts |
| `auth-service` | Cloud | Login, JWT, RBAC roles |
| `config-service` | Cloud | Threshold CRUD → push `config.update` to Fog |
| `dashboard-service` | Cloud | Chart-ready JSON from InfluxDB + live pond/aerator/feeder status |
| `alert-service` | Cloud | On critical alerts: **real email** (via MailHog); exposes notification history |
| `api-gateway` | Cloud | Single entry, JWT validation, rate limiting, serves the dashboard + Swagger |

### Message topics (MQTT `/` ⇄ AMQP `.`)
| Topic | Payload |
|---|---|
| `fog/{pond_id}/sensors/telemetry` | `{ pond_id, timestamp, sensors:{ do_mg_l, temp_c, ph } }` |
| `fog/{pond_id}/sensors/telemetry/clean` | normalized telemetry (internal) |
| `fog/{pond_id}/actuators/aerator/status` | `{ state, reason, trigger_value }` |
| `fog/{pond_id}/actuators/feeder/status` | `{ state: FEEDING\|SKIPPED, reason, amount_g, temp_c }` |
| `cloud/{farm_id}/telemetry/batch` | `[ {telemetry}, ... ]` |
| `cloud/{farm_id}/config/update` | `{ config_version, thresholds:{ min_do, do_safe, max_ph, feed_temp_min } }` |
| `cloud/system/alerts/critical` | `{ severity, message, pond_id, timestamp }` |

## Prerequisites
- **Docker Desktop** (Windows/Mac/Linux) with **≥ 6 GB RAM** allocated (ThingsBoard is memory-heavy).
- Ports free on the host: 1025, 1880, 1883, 3000, 5432, 5672, 5673, 8025, 8080, 8086, 8883, 15672, 15673.

## Run

```bash
docker compose up -d --build
```

First start takes a few minutes (ThingsBoard initializes its DB). Watch progress:

```bash
docker compose ps
docker compose logs -f analytics-service   # shows ThingsBoard device provisioning
```

### Consoles
| UI | URL | Login |
|---|---|---|
| **Control dashboard** (drive the demo here) | http://localhost:3000 | `manager` / `manager123` |
| **API docs** (Swagger) | http://localhost:3000/api-docs | — |
| Node-RED (sensor simulator) | http://localhost:1880 | — |
| **Email inbox** (MailHog — real emails land here) | http://localhost:8025 | — |
| ThingsBoard (admin panel) | http://localhost:8080 | `tenant@thingsboard.org` / `tenant` |
| Fog RabbitMQ management | http://localhost:15672 | `iot` / `iot` |
| Cloud RabbitMQ management | http://localhost:15673 | `iot` / `iot` |
| InfluxDB | http://localhost:8086 | `admin` / `admin_pass` |

> **Presenting to your professor?** Follow the step-by-step script in [PRESENTATION.md](PRESENTATION.md).
> The control dashboard shows live pond status + health, lets you change thresholds with sliders, and
> visualizes dissolved oxygen — it's the screen to demo from.

### API users (RBAC)
| Username | Password | Role |
|---|---|---|
| `admin` | `admin123` | owner |
| `manager` | `manager123` | manager |
| `worker` | `worker123` | worker |
| `tech` | `tech123` | technician |

## Demo scenarios

Helper scripts drive the full API flow:
- PowerShell: `./scripts/demo-api.ps1`
- Bash: `./scripts/demo-api.sh`

### 1. Live monitoring
Open ThingsBoard → **Entities → Devices** → `P-01/P-02/P-03` → **Latest telemetry**. DO/temp/pH update
every few seconds (IoT → Fog → Cloud → ThingsBoard).

### 2. Aeration control (Fog)
In Node-RED (http://localhost:1880) click **"Force LOW DO (all ponds)"**. Then:
```bash
docker compose logs -f aeration-control   # -> aerator ON (reason DO_LOW)
docker compose logs -f alert-service      # -> real email sent to MailHog
```
Click **"Back to NORMAL DO"** → aerator turns OFF once DO recovers (hysteresis).

### 2b. Automated feeding (Fog) — the temperature gate
With `FEED_DEMO_INTERVAL_SEC` set (see `.env`), `automated-feeding` attempts to feed every N seconds
instead of waiting for a scheduled hour, so the behavior is visible immediately:
- Normally: dashboard **Feeder** badge shows **FEEDING** every cycle (green).
- In Node-RED click **"Force COLD water (all ponds)"** — water temperature drops below
  `feed_temp_min`, and the badge switches to **SKIPPED** (amber) with reason "water too cold":
  ```bash
  docker compose logs -f automated-feeding   # -> "feeding skipped (too cold)"
  ```
- Click **"Back to NORMAL temp"** → feeding resumes on the next cycle.

### 2c. Notifications & real email
Any critical alert (e.g. from step 2) triggers `alert-service`, which sends a **real SMTP email** to
MailHog (http://localhost:8025) — open it and read the actual message.

The dashboard's **Notifications** panel polls `GET /api/notifications` and pops a toast the moment a
new alert arrives; each entry shows whether the email send succeeded (✓/✗).

### 3. Config propagation (Cloud → Fog)
```bash
# login, then raise min_do so aerators trip more easily
TOKEN=$(curl -s localhost:3000/api/auth/login -H 'content-type: application/json' \
  -d '{"username":"manager","password":"manager123"}' | jq -r .token)
curl -s -X PUT localhost:3000/api/config/thresholds/farm_1 \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"min_do":6.0}'
docker compose logs -f config-sync   # -> "applied config update to fog"
```
`aeration-control` picks up the new threshold within ~10s.

### 4. Offline buffering (the core Fog-computing point)
```bash
docker compose stop cloud-rabbitmq          # simulate internet outage
docker compose logs -f config-sync          # telemetry buffers in fogdb, aeration still works
docker compose start cloud-rabbitmq         # reconnect
docker compose logs -f config-sync          # -> "flushed telemetry batch to cloud"
```

### 5. Dashboard reporting
```bash
curl -s localhost:3000/api/dashboard/overview -H "authorization: Bearer $TOKEN" | jq
curl -s "localhost:3000/api/dashboard/ponds/P-01/telemetry?range=6h" -H "authorization: Bearer $TOKEN" | jq
```

## Reset
```bash
docker compose down -v      # removes containers + volumes (fresh ThingsBoard/DB/broker state)
```

## Notes
- Feeding is scheduled by hour; `FEED_DEMO_INTERVAL_SEC` (set in `.env`) overrides this to feed every
  N seconds for demos — set it to `0`/remove it to go back to real hourly scheduling.
- Email is **real** SMTP delivered to MailHog, a local mail-catcher — nothing leaves the machine, and
  no real credentials are needed. Swap `MAILHOG_HOST`/`MAILHOG_SMTP_PORT` in `.env` for a real SMTP
  provider (SendGrid, Gmail, etc.) to actually deliver mail.
- ThingsBoard alarms can additionally be configured via its rule engine on the `do_mg_l` key; the
  `alert-service` here provides the notification path independent of ThingsBoard.
- This is a prototype: secrets live in `.env` for convenience — rotate them for any real deployment.
