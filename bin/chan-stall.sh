#!/bin/bash
while true; do bun "$(dirname "$0")/chan-stall.mjs"; [ "$1" = once ] && break; sleep 1800; done
