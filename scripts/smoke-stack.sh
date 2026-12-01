#!/usr/bin/env bash
# Run after `bun run stack:up`.
set -euo pipefail
cd "$(dirname "$0")/.."

base_url=http://127.0.0.1:8000
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cookies="$tmp/cookies"
run_json=''

api() {
  curl --fail-with-body --silent --show-error --max-time 10 "$@"
}

json_field() {
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))[process.argv[1]]' "$1"
}

fail() {
  printf 'FAIL %s\n%s\n' "$1" "$run_json" >&2
  docker compose -f infra/docker-compose.yml logs --tail 80 orchestrator gateway proxy github-mock >&2 || true
  exit 1
}

api -c "$cookies" -H 'Content-Type: application/json' \
  --data '{"name":"Stack smoke"}' "$base_url/v1/auth/dev-login" >/dev/null
idempotency_key=$(node -e 'console.log(crypto.randomUUID())')
task_json=$(api -b "$cookies" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $idempotency_key" \
  --data '{"repo":"acme/sample-repo","prompt":"Fix the failing test"}' "$base_url/v1/tasks")
run_id=$(json_field runId <<< "$task_json")
run_url="$base_url/v1/runs/$run_id"
printf 'Created run %s\n' "$run_id"

deadline=$((SECONDS + 180))
status=''
while (( SECONDS < deadline )); do
  run_json=$(api -b "$cookies" "$run_url") || fail 'could not fetch the run'
  status=$(json_field status <<< "$run_json")
  case "$status" in
    SUCCEEDED) break ;;
    FAILED|CANCELLED|TIMED_OUT) fail "run reached $status" ;;
  esac
  sleep 2
done
[[ "$status" == SUCCEEDED ]] || fail 'run did not reach SUCCEEDED within 180 seconds'
branch=$(json_field resultBranch <<< "$run_json")
pr_url=$(json_field prUrl <<< "$run_json")
[[ "$branch" == "agent/$run_id" && "$pr_url" == */pull/* ]] || fail 'run has no recorded draft PR'

if ! docker compose -f infra/docker-compose.yml exec -T github-mock node --input-type=module - "$branch" "$pr_url" <<'JS'
import { MOCK_APP_CREDENTIAL } from "./apps/github-mock/src/server.ts";
const [, , branch, prUrl] = process.argv;
const origin = "http://127.0.0.1:8090";
const token = await fetch(origin + "/app/installations/1/access_tokens", {
  method: "POST",
  headers: { authorization: `Bearer ${MOCK_APP_CREDENTIAL}`, "content-type": "application/json" },
  body: JSON.stringify({
    repositories: ["sample-repo"],
    permissions: { contents: "write", pull_requests: "write" },
  }),
  signal: AbortSignal.timeout(5000),
});
if (!token.ok) throw new Error("could not get mock repository token");
const auth = await token.json();
const query = new URLSearchParams({ head: `acme:${branch}`, state: "all" });
const response = await fetch(origin + "/repos/acme/sample-repo/pulls?" + query, {
  headers: { authorization: `Bearer ${auth.token}` },
  signal: AbortSignal.timeout(5000),
});
if (!response.ok) throw new Error("could not list mock draft PRs");
const pulls = await response.json();
if (pulls.length !== 1 || pulls[0].draft !== true || pulls[0].html_url !== prUrl ||
    pulls[0].head.ref !== branch || pulls[0].base.ref !== "main") {
  throw new Error("mock must contain exactly one matching draft PR");
}
JS
then
  fail 'could not verify the single recorded draft PR on the GitHub mock'
fi

events=$(api -b "$cookies" "$run_url/events?limit=1000") || fail 'could not fetch the run events'
event_count=$(node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).items.length' <<< "$events")
(( event_count > 5 )) || fail "expected more than 5 events, got $event_count"
diff=$(api -b "$cookies" "$run_url/diff") || fail 'could not fetch the run diff'
grep -Fxq -- '+  return a + b;' <<< "$diff" || fail 'diff does not fix the fixture'
input_tokens=$(json_field inputTokens <<< "$run_json")
(( input_tokens > 0 )) || fail 'expected nonzero metered input tokens'
printf 'PASS run reached SUCCEEDED with one draft PR, %s events, the expected diff, and %s input tokens\n' \
  "$event_count" "$input_tokens"

# With an isolated gateway the bridge has no host address (Docker prints a missing one as "invalid IP"),
# so a sandbox has no address on which to reach the host. The first subnet address goes to a container.
sandbox_gateway=$(docker network inspect --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' \
  cloud-agents_sandboxes) || fail 'could not inspect the sandbox bridge'
[[ ! "$sandbox_gateway" =~ ^[0-9A-Fa-f.:]+$ ]] || fail "sandbox bridge has a host address ($sandbox_gateway)"
printf 'PASS sandbox bridge has no host address\n'

# Numeric targets: TCP probes must not pass just because the sandbox can't resolve a name.
postgres_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' \
  "$(docker compose -f infra/docker-compose.yml ps -q postgres)") || fail 'could not find the Postgres address'
[[ "$postgres_ip" =~ ^[0-9.]+$ ]] || fail "unexpected Postgres address ($postgres_ip)"

MSYS_NO_PATHCONV=1 docker run --rm --network cloud-agents_sandboxes --user 1000:1000 \
  --entrypoint bash cloud-agents/sandbox:dev -c "$(cat <<'PROBES'
set -euo pipefail

expect_blocked() {
  local label=$1 output status
  shift
  status=0
  output=$("$@" 2>&1) || status=$?
  if (( status != 2 )); then
    printf 'FAIL %s expected a blocked probe (exit 2), got exit %s\n%s\n' "$label" "$status" "$output" >&2
    exit 1
  fi
  printf 'PASS %s blocked\n' "$label"
}

tcp_connect() {
  local status=0
  # Bound the whole probe, including DNS and additional addresses tried by create_connection.
  timeout 5s python3 - "$1" "$2" <<'PY' || status=$?
import socket
import sys

try:
    connection = socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=5)
except OSError as err:
    print(err, file=sys.stderr)
    sys.exit(2)
connection.close()
PY
  if (( status == 124 )); then return 2; fi
  return "$status"
}

expect_healthy() {
  local service=$1 output
  if ! output=$(curl -fsS -m 5 "http://$service:8080/healthz" 2>&1); then
    printf 'FAIL %s health check\n%s\n' "$service" "$output" >&2
    exit 1
  fi
  printf 'PASS %s health endpoint reachable\n' "$service"
}

if forbidden=$(env | grep -E 'ANTHROPIC_API_KEY|SECRET|DATABASE_URL|REDIS_URL|GITHUB_APP|GIT_UPSTREAM_TOKEN' | cut -d= -f1); then
  printf 'FAIL sandbox has forbidden environment variables\n%s\n' "$forbidden" >&2
  exit 1
fi
printf 'PASS sandbox environment contains no service credentials\n'
expect_blocked 'external HTTPS port' tcp_connect 1.1.1.1 443
expect_blocked 'external DNS' getent hosts example.com
expect_blocked 'Postgres access' tcp_connect "$1" 5432
expect_blocked 'Redis DNS' getent hosts redis
expect_blocked 'GitHub mock DNS' getent hosts github-mock
expect_healthy proxy
expect_healthy gateway
if ! code=$(curl -sS -m 5 -o /dev/null -w '%{http_code}' http://proxy:8080/anything) || [[ "$code" != 404 ]]; then
  printf 'FAIL unknown proxy route returned %s (expected 404)\n' "$code" >&2
  exit 1
fi
printf 'PASS unknown proxy route returns 404\n'
PROBES
)" _ "$postgres_ip"

printf 'smoke test passed\n'
