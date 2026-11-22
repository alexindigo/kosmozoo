#!/usr/bin/env bash
# Run inside a project VM, never on a physical host. No live ComfyUI is used.
set -euo pipefail
cd "$(dirname "$0")/../.."
WORK="$PWD"
R="${E2E_PERF_RUN:-tests/.tmp-picker-thumbnail-performance}"
test ! -e "$R" || { echo "Choose a fresh E2E_PERF_RUN; existing evidence is preserved." >&2; exit 2; }
mkdir -p "$R/home" "$R/tmp" "$R/artifacts"
chmod 1777 "$R/tmp"
R="$(realpath "$R")"
export TMPDIR="$R/tmp"
ENGINE_PORT="${E2E_ENGINE_PORT:-20140}"
FAKE_PORT="${E2E_FAKE_PORT:-20141}"
DENO_CACHE="${E2E_DENO_DIR:-$R/deno}"
mkdir -p "$DENO_CACHE"
DENO_CACHE="$(realpath "$DENO_CACHE")"
caps=(--memory=4g --memory-swap=4g --pids-limit=256 --cpus=2)
mounts=(-v "$WORK":/work -v "$R":/run-work -v "$DENO_CACHE":/deno-dir -w /work -e DENO_DIR=/deno-dir -e TMPDIR=/run-work/tmp)
names=(kz-picker-perf-build kz-picker-perf-fake kz-picker-perf-engine kz-picker-perf-browser)
for port in "$ENGINE_PORT" "$FAKE_PORT" 9478; do
  test -z "$(ss -ltnH "sport = :$port")" || { echo "Port $port is occupied" >&2; exit 2; }
done
for name in "${names[@]}"; do
  ! docker inspect "$name" >/dev/null 2>&1 || { echo "Container $name already exists" >&2; exit 2; }
done
cleanup() {
  for name in fake engine; do docker logs "kz-picker-perf-$name" > "$R/$name.log" 2>&1 || true; done
  docker stop -t 8 "${names[@]}" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker run --rm --name kz-picker-perf-build --network host "${caps[@]}" "${mounts[@]}" \
  denoland/deno:latest sh -c 'deno task deps && deno run --frozen --cached-only --allow-all build.mjs' > "$R/build.log" 2>&1
docker run -d --rm --name kz-picker-perf-fake --network host "${caps[@]}" "${mounts[@]}" \
  denoland/deno:latest run --frozen --cached-only --allow-all tests/fake-comfy.mjs --port "$FAKE_PORT" --bulk 3000 >/dev/null
docker run -d --rm --name kz-picker-perf-engine --network host "${caps[@]}" "${mounts[@]}" \
  -e HOME=/run-work/home -e KOZMOZOO_STATE=/run-work/state -e KOZMOZOO_CACHE=/run-work/cache \
  -e KOZMOZOO_HOSTS="fake=127.0.0.1:$FAKE_PORT" -e KOZMOZOO_PORT="$ENGINE_PORT" -e KOZMOZOO_BIND=127.0.0.1 \
  denoland/deno:latest run --frozen --cached-only --allow-all src/main.mjs >/dev/null
for url in "http://127.0.0.1:$FAKE_PORT/api/system_stats" "http://127.0.0.1:$ENGINE_PORT/api/runtime"; do
  ready=false
  for _ in $(seq 1 100); do if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then ready=true; break; fi; sleep .25; done
  test "$ready" = true || { echo "Not ready: $url" >&2; exit 1; }
done
# Prime the inventory before sampling pending counts (startup can briefly be 0).
curl -fsS --max-time 60 "http://127.0.0.1:$ENGINE_PORT/api/collections/fake/entries" >/dev/null
ready=false
for _ in $(seq 1 180); do
  curl -fsS "http://127.0.0.1:$ENGINE_PORT/api/prefetch" > "$R/prefetch.json"
  if jq -e '.dimsPending == 0' "$R/prefetch.json" >/dev/null; then ready=true; break; fi
  sleep 1
done
test "$ready" = true || { echo 'Dimension pass did not drain' >&2; exit 1; }
curl -fsS -X POST -H 'Content-Type: application/json' -d '{"paused":true}' "http://127.0.0.1:$ENGINE_PORT/api/prefetch" > "$R/paused.json"
rc=0
timeout --kill-after=10s 240 docker run --rm --name kz-picker-perf-browser --network host "${caps[@]}" "${mounts[@]}" \
  -e HOME=/run-work/home -e TZ=America/Los_Angeles \
  -e E2E_ENGINE="http://127.0.0.1:$ENGINE_PORT" -e E2E_FAKE="http://127.0.0.1:$FAKE_PORT" -e E2E_EVIDENCE=/run-work/artifacts \
  -e E2E_PERF_MEASURE_ONLY="${E2E_PERF_MEASURE_ONLY:-0}" \
  --entrypoint node mcr.microsoft.com/playwright:v1.49.1-noble /work/tests/e2e/picker-thumbnail-performance.cjs > "$R/browser.log" 2>&1 || rc=$?
echo "$rc" > "$R/browser.rc"
cat "$R/browser.log"
exit "$rc"
