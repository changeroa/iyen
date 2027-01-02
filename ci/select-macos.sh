#!/usr/bin/env bash
# Usage: select-macos.sh <pull_request|push> <base SHA> <head SHA>
# Prints macos=false only for a pull request that changes documents alone. No macOS test reads these:
# docs/**/*.md, archive/**/*.md and the README*.md files at the root.
set -euo pipefail

event=${1:?expected event name}
macos=true
if [[ $event == pull_request ]]; then
  changed=$(mktemp)
  trap 'rm -f -- "$changed"' EXIT
  git diff --name-only --no-renames -z "${2:?expected base SHA}...${3:?expected head SHA}" -- > "$changed"
  if [[ -s $changed ]]; then
    macos=false
    while IFS= read -r -d '' path; do
      case $path in
        docs/*.md | archive/*.md) ;;
        README*.md) [[ $path != */* ]] || macos=true ;;
        *) macos=true ;;
      esac
    done < "$changed"
  fi
fi
printf 'macos=%s\n' "$macos"
