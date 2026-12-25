#!/usr/bin/env bash
# JAMAIS JOUÉ (25/12) : écrit sans image (disque), vérifié par `bash -n` seulement. À jouer
# sur l'image avant toute fusion de la #234 et de la branche des droits ; ses checks n'entrent
# dans expected-checks-rehearse.txt qu'une fois joués.
#
# What a departure stops, on the running rehearsal stack, with the fake model (fake-llm.mjs),
# through the signing proxy and the gateway as a browser reaches them (C on #234):
#   departure-checks.sh <data folder> <compose project> <owner>
# A. Removed from the page: their running turn, their queued turn, their task's run, their
#    mission and their computer all stop, while another person's turn in the same channel
#    goes to its end; a computer call in flight at the stop does not start it again.
# B. A help between agents under way stops with its parent turn.
# C. The table empty: nothing stops, nothing starts; a departure written meanwhile is applied
#    once it is repaired, and then everything starts again.
# D. The workbench restarted between the stop of the work and that of the computer: the
#    computer is turned off after the restart.
# Leaves the table as it found it. Prints one OK/KO line per check; exits with the number of KO.
set -uo pipefail
data=${1:?data folder}; project=${2:?project}; owner=${3:?owner}
base=http://127.0.0.1:18080/mndt-api
origin=http://127.0.0.1:18080
members=$(dirname "$data")/members
image=$(docker inspect -f '{{.Config.Image}}' $project-workbench)
leaver=recette-depart@datanalysis.re
stayer=recette-reste@datanalysis.re
ko=0; okc=0
check() { if [ "$2" = 1 ]; then echo "OK  $1  $3"; okc=$((okc + 1)); else echo "KO  $1  $3"; ko=$((ko + 1)); fi; }
as_root_cat() { docker run --rm --user 0 --network none -v "$1:/f:ro" --entrypoint cat "$image" "/f/$2" 2>/dev/null; }
put_table() { docker run --rm --user 0 --network none -e T="$1" -v "$members:/m" --entrypoint sh "$image" -c 'printf "%s\n" "$T" > /m/grants.json && chown 65532:65532 /m/grants.json && chmod 600 /m/grants.json' >/dev/null 2>&1; }
ledger_removal() { # <subject>: a removal written in the ledger as the service writes it, the table not holding it
  local id; id=$(python3 -c 'import os,time; n=int(time.time()*1000); d="0123456789abcdefghijklmnopqrstuvwxyz"; s=""
while n: n,r=divmod(n,36); s=d[r]+s
print("chg_"+s+"_"+os.urandom(6).hex())')
  docker run --rm --user 0 --network none -e ID="$id" -e S="$1" -e A="$owner" -v "$members:/m" --entrypoint sh "$image" -c \
    'printf "{\"id\":\"%s\",\"state\":\"intended\",\"subject\":\"%s\",\"actor\":\"%s\",\"at\":\"x\",\"before\":\"owner\",\"after\":null}\n{\"id\":\"%s\",\"state\":\"applied\",\"at\":\"x\"}\n" "$ID" "$S" "$A" "$ID" >> /m/changes.jsonl && chown 65532:65532 /m/changes.jsonl' >/dev/null 2>&1
}
change() { # <who> <grant|revoke> <json>: the members service, as the page calls it
  curl -s -o /dev/null -w '%{http_code}' -X POST -H "x-forwarded-email: $1" -H "origin: $origin" -H 'content-type: application/json' --data "$3" "$base/members/$2"
}
api() { # <who> <method> <path> [json]: the body
  curl -s -m 60 -X "$2" -H "x-forwarded-email: $1" -H "origin: $origin" -H 'content-type: application/json' -H 'x-mndt-shows-proposal: 1' \
    ${4:+--data "$4"} "$base$3"
}
pass() { sleep 35; }
state_json() { docker exec $project-workbench sh -c 'cat "$DSH_MNDT_STATE"' 2>/dev/null; }
# A turn's status read in the state itself: the API serves nothing while the table is empty.
turn_status() { state_json | jq -r --arg m "$1" '[.messages[]? | select(.id == $m) | .turns[0].status // "none"][0] // "none"'; }
turn_reason() { state_json | jq -r --arg m "$1" '[.messages[]? | select(.id == $m) | .turns[0].reason // ""][0] // ""'; }
say() { api "$1" POST "/channels/$channel/messages" "{\"text\":\"$2\"}" | jq -r '.message.id // empty'; }
computer_of() { docker ps --filter "label=mndt.member=$1" --format '{{.Names}}' | head -1; }
sidecar_container() { docker ps -q --filter "label=com.docker.compose.project=$project" --filter 'label=com.docker.compose.service=machines-api' | head -1; }
health() { for _ in $(seq 1 "$1"); do [ "$(curl -s -o /dev/null -w '%{http_code}' $base/health)" = 200 ] && return 0; sleep 2; done; return 1; }
original=$(as_root_cat "$members" grants.json)
# What the checks lean on exists, or they are not played: the fake model's probes, and a
# channel with at least three agents (a help asks two peers of the one asked).
fake=$(dirname "$0")/fake-llm.mjs
check depart-probes-known "$(grep -q sonde-entraide "$fake" && grep -q sonde-tache "$fake" && grep -q sonde-pc-longue "$fake" && echo 1)" \
  "fake-llm.mjs knows sonde-entraide, sonde-tache, sonde-pc-longue"

# The leaver is an owner (a mission is an owner's, on a team), the stayer an operator.
change $owner grant "{\"subject\":\"$leaver\",\"role\":\"owner\"}" >/dev/null
change $owner grant "{\"subject\":\"$stayer\",\"role\":\"operator\"}" >/dev/null
agents=$(api $owner GET /agents | jq -c '[.agents[]? | select(.retiredAt == null) | .id]')
handle=$(api $owner GET /agents | jq -r '[.agents[]? | select(.retiredAt == null) | .handle][0]')
channel=$(api $owner POST /channels "{\"name\":\"recette-depart\",\"members\":[\"$leaver\",\"$stayer\"],\"agents\":$agents,\"connectors\":[]}" | jq -r '.channel.id')
check depart-three-agents "$([ "$(jq length <<<"$agents")" -ge 3 ] && echo 1)" "agents in the channel: $(jq length <<<"$agents")"

# ---- A. Removed from the page: everything of theirs stops, the other person's turn ends.
api $leaver POST /me/machine/start '{}' >/dev/null; sleep 20
# On before it is required off: a computer never started proves nothing.
check depart-computer-was-on "$([ -n "$(computer_of $leaver)" ] && echo 1)" "their computer before the removal: « $(computer_of $leaver) »"
task_card=$(say $leaver "@$handle sonde-tache"); sleep 20
card=$(api $owner GET '/approvals?state=pending' | jq -r '[.approvals[]? | select(.kind == "propose_schedule")][0].id // empty')
task=$(api $owner POST "/approvals/$card/decide" '{"decision":"approved"}' | jq -r '.schedule.id // empty')
running=$(say $leaver "@$handle sonde-pc-longue")       # its computer call in flight (40 s)
queued=$(say $leaver "@$handle sonde-attente-60")
other=$(say $stayer "@$handle sonde-attente-5 bonjour")
api $leaver POST "/schedules/$task/run" '{}' >/dev/null    # queued behind, as the queue is one at a time
mission=$(api $leaver POST /missions '{"kind":"custom","prompt":"Message qui te mentionne : sonde-attente-120"}' | jq -r '.mission.id // .id // empty')
sleep 10
removed=$(change $owner revoke "{\"subject\":\"$leaver\"}")
sleep 60
check depart-turns-stopped "$([ "$(turn_status "$running")" = cancelled ] && [ "$(turn_status "$queued")" = cancelled ] && echo 1)" \
  "revoke $removed; running $(turn_status "$running"), queued $(turn_status "$queued") (task card asked by $task_card)"
check depart-other-turn-ends "$([ "$(turn_status "$other")" = done ] && echo 1)" "the stayer's turn in the same channel: $(turn_status "$other")"
task_state=$(api $owner GET /schedules | jq -r --arg t "$task" '[.schedules[]? | select(.id == $t) | "\(.state) \(if has("pausedBecause") then .pausedBecause else "NO-pausedBecause-FIELD" end)"][0] // "none"')
check depart-task-stopped "$([ "$task_state" = 'paused requester-left' ] && echo 1)" "their task (the field pausedBecause served): $task_state"
mission_state=$(api $owner GET /missions | jq -r --arg m "$mission" '[.missions[]? | select(.id == $m) | .state][0] // "none"')
check depart-mission-stopped "$([ "$mission_state" = failed ] || [ "$mission_state" = cancelled ] && echo 1)" "their mission $mission: $mission_state"
check depart-computer-off "$([ -z "$(computer_of $leaver)" ] && echo 1)" "their computer: « $(computer_of $leaver) »"
# The call that was in flight ends meanwhile (40 s): its token is no one's, the computer stays off.
sleep 45
check depart-computer-stays-off "$([ -z "$(computer_of $leaver)" ] && echo 1)" "after the call in flight ended: « $(computer_of $leaver) »"

# ---- B. A help between agents under way stops with its parent turn.
change $owner grant "{\"subject\":\"$leaver\",\"role\":\"owner\"}" >/dev/null; sleep 2
helped=$(say $leaver "@$handle sonde-entraide sonde-lente")
sleep 20
# Under way before the removal: a help never asked proves nothing.
help_before=$(state_json | jq -r --arg m "$helped" '[.messages[]? | select(.id == $m) | .turns[0].help.state // "none"][0] // "none"')
check depart-help-was-under-way "$([ "$help_before" = asked ] || [ "$help_before" = advising ] && echo 1)" "the help before the removal: $help_before"
change $owner revoke "{\"subject\":\"$leaver\"}" >/dev/null
sleep 40
help_json=$(state_json | jq -c --arg m "$helped" '[.messages[]? | select(.id == $m)][0] // {}')
check depart-help-stops "$([ "$(turn_status "$helped")" = cancelled ] && grep -q 'tour arrêté' <<<"$help_json" && echo 1)" \
  "parent $(turn_status "$helped"), the help closed « tour arrêté »: $(grep -c 'tour arrêté' <<<"$help_json")"

# ---- C. The table empty: nothing stops, nothing starts; repaired, the departure meanwhile applies.
change $owner grant "{\"subject\":\"$leaver\",\"role\":\"owner\"}" >/dev/null; sleep 2
api $leaver POST /me/machine/start '{}' >/dev/null; sleep 20
check depart-empty-computer-was-on "$([ -n "$(computer_of $leaver)" ] && echo 1)" "their computer before the table is emptied: « $(computer_of $leaver) »"
held=$(say $stayer "@$handle sonde-attente-60")
waiting=$(say $stayer "@$handle ensuite")
sleep 5
put_table '{"grants":[]}'; ledger_removal "$leaver"; pass
held_status=$(turn_status "$held")
check depart-empty-stops-nothing "$([ -n "$(computer_of $leaver)" ] && { [ "$held_status" = running ] || [ "$held_status" = done ]; } && echo 1)" \
  "table empty: the leaver's computer « $(computer_of $leaver) », the turn under way $held_status (running or done required)"
sleep 30
check depart-empty-starts-nothing "$([ "$(turn_status "$waiting")" = cancelled ] && grep -q 'ne peuvent pas être lus' <<<"$(turn_reason "$waiting")" && echo 1)" \
  "the turn waiting: $(turn_status "$waiting") « $(turn_reason "$waiting") »"
put_table "$(jq -c --arg s "$leaver" '.grants |= map(select(.subject != $s))' <<<"$original" | jq -c --arg s "$stayer" '.grants += [{subject: $s, role: "operator"}]')"; pass
check depart-applied-once-repaired "$([ -z "$(computer_of $leaver)" ] && echo 1)" "repaired without the leaver: their computer « $(computer_of $leaver) »"
again=$(say $stayer "@$handle sonde-attente-2 de nouveau"); sleep 30
check depart-repaired-starts "$([ "$(turn_status "$again")" = done ] && echo 1)" "repaired: a new turn $(turn_status "$again")"

# ---- D. A restart between the stop of the work and that of the computer.
change $owner grant "{\"subject\":\"$leaver\",\"role\":\"owner\"}" >/dev/null; sleep 2
api $leaver POST /me/machine/start '{}' >/dev/null; sleep 20
check depart-restart-computer-was-on "$([ -n "$(computer_of $leaver)" ] && echo 1)" "their computer before the restart: « $(computer_of $leaver) »"
sidecar=$(sidecar_container)
docker pause "$sidecar" >/dev/null       # its /pcs/stop hangs: the follower is in the computers' phase
change $owner revoke "{\"subject\":\"$leaver\"}" >/dev/null
sleep 5
docker restart $project-workbench >/dev/null
docker unpause "$sidecar" >/dev/null
health 60 >/dev/null; pass
check depart-restart-computer-off "$([ -z "$(computer_of $leaver)" ] && echo 1)" "after a restart between the two phases: their computer « $(computer_of $leaver) »"

put_table "$original"; sleep 2
table_after=$(as_root_cat "$members" grants.json)
check depart-table-back "$([ "$(sha256sum <<<"$original")" = "$(sha256sum <<<"$table_after")" ] && echo 1)" "the role table as found"
echo "departure-checks: $okc OK, $ko KO (JAMAIS JOUÉ avant ce passage)"
exit $ko
