#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm run resources
npm run aggregate
exec npm run dev -- "$@"
