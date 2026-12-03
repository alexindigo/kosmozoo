#!/bin/bash
# Guest-side only; stdin via the pinned picker-scroll guest.sh route.
set -euo pipefail
[[ $(timeout 5s sudo -n cat /sys/class/dmi/id/product_uuid) == eaed5608-549d-45ca-89a4-b34bebe543ae ]]
root=$HOME/kosmozoo-source-registry
tree=${1:?baseline or candidate}
id=${2:?unique run name}
[[ $tree == baseline || $tree == candidate ]]
[[ $id =~ ^[a-z0-9-]+$ ]]
src=$root/$tree
run=$root/evidence/$id
export TMPDIR=$root/tmp
deno=docker.io/denoland/deno:latest
browser=mcr.microsoft.com/playwright:v1.49.1-noble
mkdir -m 700 "$run"
mkdir -m 1777 "$run"/{home,tmp,artifacts,state,cache}
mkdir -m 755 "$run/no-plugins"
mode=$(stat -c %a "$src")
for role in build fake gates engine browser; do ! timeout 5s docker inspect "kz-sreg-$role" >/dev/null 2>&1; done
for port in {19671..19675}; do [[ -z $(timeout 5s ss -ltnH "sport = :$port") ]]; done
cleanup() {
  rc=$?
  for name in fake gates engine; do timeout 5s docker logs "kz-sreg-$name" > "$run/$name.log" 2>&1 || true; done
  timeout 20s docker stop -t 3 kz-sreg-{engine,fake,gates,browser,build} >/dev/null 2>&1 || true
  chmod "$mode" "$src"
  chmod 700 "$run"
  timeout 5s docker ps --filter name=kz-sreg- --format '{{.Names}}' > "$run/remaining-containers.log"
  printf '%s\n' "$rc" > "$run/rc"
}
trap cleanup EXIT
# Burn-warning adapter's 0711 workaround: bind roots traversable by the image
# user only during the run. Restore the prior mode, not an assumed default.
chmod 711 "$src" "$run"
common=(--pull never --rm --memory=4g --memory-swap=4g --pids-limit=256 --cpus=2
  -v "$src":/work -v "$run":/runtime -w /work -e HOME=/runtime/home -e TMPDIR=/runtime/tmp)
denom=(-v "$root/deno-cache":/deno-cache -e DENO_DIR=/deno-cache)
timeout --kill-after=5s 120s docker run "${common[@]}" "${denom[@]}" --network bridge --name kz-sreg-build \
  "$deno" run --frozen --allow-all build.mjs > "$run/build.log" 2>&1 || { tail -n 12 "$run/build.log"; exit 2; }
printf 'Frozen client build: exit 0\n'
start() { local role=$1; shift; timeout 15s docker run -d "${common[@]}" "${denom[@]}" --network host --name "kz-sreg-$role" "$@" >/dev/null; }
start fake "$deno" run --frozen --cached-only --allow-all tests/fake-comfy.mjs --port 19672 --bulk 0
start gates "$deno" run --frozen --cached-only --allow-net=127.0.0.1:19673,127.0.0.1:19674 tests/e2e/source-registry-gates.mjs
ready() { timeout 15s bash -c 'until curl -fsS --max-time 1 "$1" >/dev/null 2>&1; do sleep .1; done' _ "$1"; }
ready http://127.0.0.1:19672/api/system_stats
ready http://127.0.0.1:19673/__gate
start engine -e KOZMOZOO_BIND=127.0.0.1 -e KOZMOZOO_PORT=19671 -e KOZMOZOO_STATE=/runtime/state \
  -e KOZMOZOO_CACHE=/runtime/cache -e KOZMOZOO_PLUGINS=/runtime/no-plugins \
  -e KOZMOZOO_HOSTS=Stalled=127.0.0.1:19673,Healthy=127.0.0.1:19672 \
  "$deno" run --frozen --cached-only --allow-all src/main.mjs
ready http://127.0.0.1:19671/api/runtime
rc=0
timeout --kill-after=5s 95s docker run "${common[@]}" --network host --name kz-sreg-browser --entrypoint node \
  -e TZ=America/Los_Angeles -e E2E_WORKSPACE=/work -e E2E_EVIDENCE=/runtime/artifacts -e KZ_BROWSER_TREE="$tree" \
  "$browser" /work/tests/e2e/source-registry-refresh.cjs > "$run/browser.log" 2>&1 || rc=$?
tail -n 16 "$run/browser.log"
exit "$rc"
