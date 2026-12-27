#!/usr/bin/env bash
set -euo pipefail

build_candidate() {
  local label
  local -a labels=()
  while IFS= read -r label; do
    [[ -z "$label" ]] || labels+=(--label "$label")
  done <<< "${IMAGE_LABELS:-}"
  node "$source_root/dev/qualification-result.cjs" source "$source_root" "$evidence_root/candidate-source.json"
  docker buildx build --load --platform linux/amd64 \
    "${labels[@]}" \
    --build-arg "KOZMOZOO_REVISION=$revision" \
    --label "org.opencontainers.image.revision=$revision" \
    --tag "$candidate" --iidfile "$evidence_root/image-id" "$source_root" 2>&1 | tee "$evidence_root/build.log"
  image_id=$(cat "$evidence_root/image-id")
  [[ "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]]
  docker image inspect "$image_id" > "$evidence_root/image-inspect.json"
  node "$source_root/dev/qualification-result.cjs" inspect "$evidence_root/image-inspect.json" "$image_id" "$revision" > "$evidence_root/image-identity.json"
}

qualify_candidate() {
  docker pull denoland/deno:latest
  docker pull mcr.microsoft.com/playwright:v1.49.1-noble
  node "$source_root/tests/e2e/qualify.cjs" --group automated \
    --engine-image "$image_id" --engine-revision "$revision" \
    --guest-address "$guest_address" --source-root "$source_root" \
    --run-root "$evidence_root/browser"
}

verify_qualification() {
  node "$source_root/dev/qualification-result.cjs" verify "$evidence_root/browser/summary.json" \
    "$image_id" "$revision" "$evidence_root/candidate-source.json" > "$evidence_root/qualification.pending"
  mv -- "$evidence_root/qualification.pending" "$evidence_root/qualification.json"
}

main() {
  if [[ $# != 4 ]]; then echo 'Usage: qualify-image.sh CANDIDATE REVISION EVIDENCE_ROOT GUEST_ADDRESS' >&2; return 2; fi
  candidate=$1 revision=$2 evidence_root=$3 guest_address=$4
  source_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
  [[ -n "$candidate" && -n "$revision" && -n "$guest_address" && "$evidence_root" = /* ]]
  mkdir -p -- "$evidence_root"
  evidence_root=$(cd -- "$evidence_root" && pwd -P)
  case "$evidence_root/" in "$source_root/"*) echo 'Evidence must be outside the checkout' >&2; return 2;; esac
  [[ ! -e "$evidence_root/image-id" && ! -e "$evidence_root/browser" && ! -e "$evidence_root/qualification.json" ]]
  build_candidate
  qualify_candidate
  verify_qualification
}

main "$@"
