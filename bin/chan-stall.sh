#!/bin/bash
while true; do bun /Users/iyen/.dori/bin/chan-stall.mjs; [ "$1" = once ] && break; sleep 1800; done
