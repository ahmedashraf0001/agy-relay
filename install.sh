#!/usr/bin/env sh
set -eu

# Resolve the checkout from this script's own location. Do not cd: relative --project,
# --claude-dir and --claude-json arguments (and the default project, the caller's cwd)
# must resolve against where the user ran this from.
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node (>=20) is not installed or not on PATH." >&2
  exit 1
fi

# The node installer installs production dependencies itself when missing (skipped for --dry-run).
exec node "$SCRIPT_DIR/bin/agy-relay.mjs" install "$@"
