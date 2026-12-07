#!/bin/sh
set -eu

if [ "${1-}" = "--help" ] && [ "$#" -eq 1 ]; then
  printf '%s\n' \
    'Usage: ./install.sh [--bin-dir DIR]' \
    '' \
    'Install a scripts symlink. Defaults to $SCRIPTS_BIN_DIR or ~/.local/bin.' \
    '--bin-dir takes precedence over SCRIPTS_BIN_DIR.'
  exit 0
fi

if ! command -v bun >/dev/null 2>&1; then
  printf '%s\n' 'Error: Bun is required on PATH. Install Bun before running this installer.' >&2
  exit 1
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
exec bun "$script_dir/src/install.ts" "$@"
