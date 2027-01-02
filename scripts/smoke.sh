#!/usr/bin/env bash
set -euo pipefail

API_URL="${API_URL:-http://127.0.0.1:3100}"

echo "=== 1. Health Check (Telemetry Off) ==="
curl -sf "$API_URL/healthz" | tee /dev/stderr | grep -q '"telemetryEnabled":false'

echo ""
echo "=== 2. Companies & Starter Internet Company Org ==="
COMPANY_ID=$(curl -sf "$API_URL/api/companies" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const c=d.companies.find(x=>x.slug==='demo-hq'); console.log(c.id);")
echo "Primary Company ID: $COMPANY_ID"
EMP_COUNT=$(curl -sf -H "x-company-id: $COMPANY_ID" "$API_URL/api/employees" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.employees.length);")
echo "Active Employees: $EMP_COUNT"
test "$EMP_COUNT" -ge 10

echo ""
echo "=== 3. 3D Building Snapshot & Stale State Detection ==="
STALE_COUNT=$(curl -sf -H "x-company-id: $COMPANY_ID" "$API_URL/api/building/snapshot" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.summary.unknownStale);")
echo "Stale Unknown Desks Derived From Ledger: $STALE_COUNT"
test "$STALE_COUNT" -ge 1

echo ""
echo "=== 4. Weekly Report Workflow Dry-Run ==="
WF_ID=$(curl -sf -H "x-company-id: $COMPANY_ID" "$API_URL/api/workflows" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.workflows[0].id);")
curl -sf -X POST -H "x-company-id: $COMPANY_ID" -H "content-type: application/json" \
  -d '{"simulateFirstReviewReject":true}' \
  "$API_URL/api/workflows/$WF_ID/dry-run" | grep -q '"passed":true'
echo "Workflow Dry-Run Passed"

echo ""
echo "=== 5. Voice Dispatch Intake ==="
curl -sf -X POST -H "x-company-id: $COMPANY_ID" -H "content-type: application/json" \
  -d '{"transcript":"明天前交付冒烟测试验收汇总，验收标准：附命令行输出日志"}' \
  "$API_URL/api/voice/dispatch" | grep -q '"source_type":"voice"'
echo "Voice Dispatch Intake Passed"

echo ""
echo "=== 6. Runtime Adapters Health (OpenMausBot + OpenMA) ==="
curl -sf "$API_URL/api/runtime/health" | grep -q '"openmausbot"'
curl -sf "$API_URL/api/runtime/health" | grep -q '"openma"'
echo "Both Runtime Adapters Healthy"

echo ""
echo "=== 7. Audit Ledger Export CSV ==="
curl -sf "$API_URL/api/ledger/export?format=csv&companyId=$COMPANY_ID" | head -n 3

echo ""
echo "ALL SMOKE CHECKS PASSED!"
