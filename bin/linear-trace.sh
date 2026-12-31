#!/bin/bash
# Every 15 min: list active Linear IYEN tickets (Ready/In Progress (검수 = waiting on owner Done, excluded)) not updated for >15 min (and <24h).
q='{"query":"{issues(first:50,filter:{team:{key:{eq:\"IYEN\"}},state:{name:{in:[\"Ready\",\"In Progress\"]}}}){nodes{identifier title updatedAt state{name} project{name}}}}"}'
while true; do
  ssh -o BatchMode=yes oracle-1 "source ~/roles/secrets/linear.env; curl -s https://api.linear.app/graphql -H \"Authorization: \$LINEAR_API_KEY\" -H 'Content-Type: application/json' -d '$q'" 2>/dev/null \
  | jq -r '.data.issues.nodes[] | (now - (.updatedAt|sub("\\.[0-9]+Z$";"Z")|fromdateiso8601)) as $a | select($a > 900 and $a < 86400) | "TICKET \(.identifier) [\(.state.name)] \(.project.name // "-") idle=\(($a/60)|floor)m \(.title)"' | grep -v -w -f <(cat "$([ -f /Users/iyen/.iyen/.home ] && echo /Users/iyen/.iyen || echo /Users/iyen/.dori)/state/linear-trace-skip.txt" 2>/dev/null; echo __none__)
  [ "$1" = once ] && break
  sleep 900
done
