#!/usr/bin/env bash
# Run after `bun run stack:up` with the default mock configuration.
set -euo pipefail
cd "$(dirname "$0")/.."

base_url=http://127.0.0.1:8000
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cookies="$tmp/cookies"

api() {
  curl --fail-with-body --silent --show-error --max-time 10 "$@"
}

json_field() {
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))[process.argv[1]]' "$1"
}

fail() {
  printf 'FAIL %s\n' "$1" >&2
  docker compose -f infra/docker-compose.yml logs --tail 80 orchestrator gateway proxy github-mock >&2 || true
  exit 1
}

create_run() {
  api -b "$cookies" -H 'Content-Type: application/json' -H "Idempotency-Key: $1" \
    --data "$2" "$base_url/v1/tasks" | json_field runId
}

stream_run() {
  curl --fail-with-body --silent --show-error --no-buffer --max-time 180 \
    -b "$cookies" "$1/stream" | tee "$tmp/stream" || fail "could not stream $1"
  grep -Fxq 'event: end' "$tmp/stream" || fail "stream ended before completion for $1"
}

printf 'Signing in as Cloud Agents Demo.\n'
api -c "$cookies" -H 'Content-Type: application/json' \
  --data '{"name":"Cloud Agents Demo"}' "$base_url/v1/auth/dev-login" >/dev/null || fail 'dev login failed'

# Task creation is scoped to this login and key, so reruns reuse the same runs.
run_id=$(create_run 'ea109a54-d1a4-4744-8bdd-4787f60983f9' \
  '{"repo":"acme/sample-repo","prompt":"Fix the failing test"}') || fail 'could not create the fixture task'
run_url="$base_url/v1/runs/$run_id"
printf 'Streaming the fixture run %s.\n' "$run_id"
stream_run "$run_url"
run_json=$(api -b "$cookies" "$run_url") || fail 'could not fetch the fixture run'
status=$(json_field status <<< "$run_json")
[[ "$status" == SUCCEEDED ]] || fail "expected SUCCEEDED, got $status"
branch=$(json_field resultBranch <<< "$run_json")
pr_url=$(json_field prUrl <<< "$run_json")
[[ "$branch" == "agent/$run_id" && "$pr_url" == */pull/* ]] || fail 'run has no recorded draft PR'

printf 'Requesting cancellation of a second, slow fixture run.\n'
cancel_id=$(create_run '230de4d9-4bda-44f3-9f08-5eff600b3a92' \
  '{"repo":"acme/sample-repo","prompt":"Wait for cancellation [mock:slow]"}') || fail 'could not create the slow task'
cancel_url="$base_url/v1/runs/$cancel_id"
api -b "$cookies" -X POST "$cancel_url/cancel" >/dev/null || fail 'could not cancel the slow run'
stream_run "$cancel_url"
run_json=$(api -b "$cookies" "$cancel_url") || fail 'could not fetch the cancelled run'
status=$(json_field status <<< "$run_json")
[[ "$status" == CANCELLED ]] || fail "expected CANCELLED, got $status"

printf 'Checking the draft pull request on the GitHub mock.\n'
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

printf 'Draft PR (GitHub mock): %s\n' "$pr_url"
