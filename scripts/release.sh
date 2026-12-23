#!/usr/bin/env bash
# Validate only. Integration, tagging, image production and release pages are separate.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# != 3 || $1 != 1.3.0 ]]; then
    echo "usage: bash scripts/release.sh 1.3.0 REVIEWED_COMMIT REVIEWED_NOTES_SHA256" >&2
    exit 2
fi
exec python3 -B scripts/release.py "$@"
