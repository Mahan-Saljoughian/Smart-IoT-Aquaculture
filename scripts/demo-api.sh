#!/usr/bin/env bash
# Drives the full API flow through the gateway. Requires curl + jq.
# Usage:  ./scripts/demo-api.sh
set -euo pipefail
BASE=${BASE:-http://localhost:3000}
FARM=${FARM:-farm_1}

echo "== 1. Login (manager) =="
TOKEN=$(curl -s "$BASE/api/auth/login" -H 'content-type: application/json' \
  -d '{"username":"manager","password":"manager123"}' | jq -r .token)
echo "token=${TOKEN:0:20}..."
AUTH="authorization: Bearer $TOKEN"

echo -e "\n== 2. Current thresholds =="
curl -s "$BASE/api/config/thresholds/$FARM" -H "$AUTH" | jq

echo -e "\n== 3. Update min_do -> 6.0 (pushes config to Fog) =="
curl -s -X PUT "$BASE/api/config/thresholds/$FARM" -H "$AUTH" \
  -H 'content-type: application/json' -d '{"min_do":6.0}' | jq

echo -e "\n== 4. Dashboard overview (latest per pond) =="
curl -s "$BASE/api/dashboard/overview" -H "$AUTH" | jq

echo -e "\n== 5. P-01 telemetry, last 6h =="
curl -s "$BASE/api/dashboard/ponds/P-01/telemetry?range=6h" -H "$AUTH" \
  | jq '{pond_id, do_points: (.series.do_mg_l|length), temp_points: (.series.temp_c|length)}'

echo -e "\n== 6. Rejected without token (expect 401) =="
curl -s -o /dev/null -w "status=%{http_code}\n" "$BASE/api/dashboard/overview"
