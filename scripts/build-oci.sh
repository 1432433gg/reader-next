#!/usr/bin/env bash
set -euo pipefail
edition=$1 arch=$2 sha=$3 out=$4
test "$(git rev-parse HEAD)" = "$sha"
case "$arch" in amd64|arm64) ;; *) exit 2 ;; esac
args=()
case "$edition" in
  lite|full) args+=(--build-arg "EDITION=$edition") ;;
  reader) ;;
  *) exit 2 ;;
esac
mkdir -p "$out"
# Each native build has a separate builder, output and cache namespace.
scope="$edition-$arch"
if [[ -n ${ACTIONS_RUNTIME_TOKEN:-} ]]; then
  args+=(--cache-from "type=gha,scope=$scope" --cache-to "type=gha,scope=$scope,mode=max")
fi
docker buildx build --platform "linux/$arch" --provenance=false --sbom=false \
  --build-arg "REVISION=$sha" "${args[@]}" \
  --output "type=oci,tar=false,dest=$out/layout" .
digest=$(python3 -B scripts/oci.py "$edition" "$sha" "$out/inputs" --capture "$out/layout" --arch "$arch")
printf '%s\n' "$digest" > "$out/digest"
echo "CHILD $edition linux/$arch $sha $digest"
