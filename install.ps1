$ErrorActionPreference = "Stop"

# Resolve the checkout from this script's own location. Do not change directory: relative
# --project, --claude-dir and --claude-json arguments (and the default project, the caller's
# cwd) must resolve against where the user ran this from.
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "node (>=20) is not installed or not on PATH."
  exit 1
}

# The node installer installs production dependencies itself when missing (skipped for --dry-run).
& node (Join-Path $ScriptDir "bin\agy-relay.mjs") install @args
exit $LASTEXITCODE
