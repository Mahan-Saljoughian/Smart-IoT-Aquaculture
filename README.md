# Smart IoT Aquaculture Monitoring & Control System

A cloud-computing course project: a **Smart IoT-Based Monitoring and Control System for
Aquaculture (fish) Farms** built on a 3-layer **IoT → Fog → Cloud** microservice architecture.

Sensors measure **dissolved oxygen (DO), temperature, and pH** in fish ponds. Low oxygen kills fish
fast, so time-critical control (aerators, feeding) runs **locally in the Fog layer and keeps working
even when the internet is down**. Management, analytics, dashboards, alerts, and configuration run in
the **Cloud layer**.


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

### API users (RBAC)
| Username | Password | Role |
|---|---|---|
| `admin` | `admin123` | owner |
| `manager` | `manager123` | manager |
| `worker` | `worker123` | worker |
| `tech` | `tech123` | technician |

## Commands
```bash
docker compose down -v      # removes containers + volumes (fresh ThingsBoard/DB/broker state)
```

```bash
docker compose stop cloud-rabbitmq      # simulate disconnection to the internet
```

```bash
docker compose up -d --build      # build again while not going down
```

```bash
./scripts/demo-api.sh     # test api
```
