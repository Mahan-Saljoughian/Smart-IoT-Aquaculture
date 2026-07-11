-- ════════════════════════════════════════════════════════════════
-- Postgres bootstrap for the Smart Aquaculture system.
-- Runs once on first container start (POSTGRES_DB=appdb is the default DB).
-- Creates a second database `fogdb` for the Fog gateway's local state.
-- Passwords for app users are seeded by the auth-service on startup (bcrypt).
-- ════════════════════════════════════════════════════════════════

-- ─────────────────────────  appdb (cloud)  ─────────────────────────
-- We are already connected to appdb here.

CREATE TABLE IF NOT EXISTS roles (
    name        TEXT PRIMARY KEY,
    description TEXT
);

INSERT INTO roles (name, description) VALUES
    ('worker',     'Farm worker: monitor current pond conditions'),
    ('manager',    'Farm manager: reports, thresholds, alerts'),
    ('technician', 'Technician: maintain sensors, gateway, services'),
    ('owner',      'Business owner: analyze performance')
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL REFERENCES roles(name),
    full_name     TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cloud source-of-truth thresholds / feeding config per farm.
CREATE TABLE IF NOT EXISTS thresholds (
    farm_id        TEXT PRIMARY KEY,
    min_do         NUMERIC NOT NULL DEFAULT 4.5,
    do_safe        NUMERIC NOT NULL DEFAULT 6.0,
    max_ph         NUMERIC NOT NULL DEFAULT 8.5,
    feed_temp_min  NUMERIC NOT NULL DEFAULT 15,
    config_version TEXT    NOT NULL DEFAULT 'v1',
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO thresholds (farm_id, min_do, do_safe, max_ph, feed_temp_min, config_version)
VALUES ('farm_1', 4.5, 6.0, 8.5, 15, 'v1')
ON CONFLICT (farm_id) DO NOTHING;

-- ─────────────────────────  fogdb (fog gateway)  ─────────────────────────
CREATE DATABASE fogdb;
\connect fogdb

-- Latest reading per pond (written by sensor-ingestion).
CREATE TABLE IF NOT EXISTS latest_readings (
    pond_id  TEXT PRIMARY KEY,
    do_mg_l  NUMERIC,
    temp_c   NUMERIC,
    ph       NUMERIC,
    ts       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Active configuration cached locally so the Fog layer works offline.
CREATE TABLE IF NOT EXISTS fog_config (
    farm_id        TEXT PRIMARY KEY,
    min_do         NUMERIC NOT NULL DEFAULT 4.5,
    do_safe        NUMERIC NOT NULL DEFAULT 6.0,
    max_ph         NUMERIC NOT NULL DEFAULT 8.5,
    feed_temp_min  NUMERIC NOT NULL DEFAULT 15,
    config_version TEXT    NOT NULL DEFAULT 'v1',
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO fog_config (farm_id, min_do, do_safe, max_ph, feed_temp_min, config_version)
VALUES ('farm_1', 4.5, 6.0, 8.5, 15, 'v1')
ON CONFLICT (farm_id) DO NOTHING;

-- Telemetry buffered locally when the Cloud is unreachable (offline mode).
CREATE TABLE IF NOT EXISTS telemetry_buffer (
    id         SERIAL PRIMARY KEY,
    payload    JSONB NOT NULL,
    synced     BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_telemetry_buffer_unsynced
    ON telemetry_buffer (synced) WHERE synced = false;

-- Feeding schedule per pond (read by automated-feeding).
CREATE TABLE IF NOT EXISTS feeding_schedule (
    pond_id   TEXT PRIMARY KEY,
    hours     INTEGER[] NOT NULL DEFAULT '{8,14,20}',  -- feed at these local hours
    amount_g  INTEGER   NOT NULL DEFAULT 100
);

INSERT INTO feeding_schedule (pond_id, hours, amount_g) VALUES
    ('P-01', '{8,14,20}', 100),
    ('P-02', '{8,14,20}', 120),
    ('P-03', '{8,14,20}',  90)
ON CONFLICT (pond_id) DO NOTHING;

-- Latest aerator state per pond (written by aeration-control).
CREATE TABLE IF NOT EXISTS aerator_status (
    pond_id       TEXT PRIMARY KEY,
    state         TEXT NOT NULL DEFAULT 'OFF',
    reason        TEXT,
    trigger_value NUMERIC,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Latest feeder state per pond (written by automated-feeding).
CREATE TABLE IF NOT EXISTS feeder_status (
    pond_id    TEXT PRIMARY KEY,
    state      TEXT NOT NULL DEFAULT 'IDLE',   -- IDLE | FEEDING | SKIPPED
    reason     TEXT,                            -- e.g. TEMP_LOW when skipped
    amount_g   INTEGER,
    temp_c     NUMERIC,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
