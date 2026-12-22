# What the update from the eleventh to the twelfth keeps, costs a member, and how it goes back
# (sourced by rehearse-update.sh; the coordination's questions of 22/12, for the guide):
#   A4  before the update: a propose_memory_scope card of the eleventh toward a lane (some are left
#       on the real instance), then the inventory (channels, pending cards, tasks, roles, notes);
#       a member's poll of the page starts, every second;
#   B7  after it: the poll stopped, its longest cut said (update-outage); the same inventory, every
#       count kept (update-data-kept); the eleventh's card refused cleanly (update-old-scope-card);
#   A4/B7 tasks: two channels made on the eleventh, its general team channel's agent in both, then
#       taken out of the second; a propose_schedule card of the eleventh in each, the first approved
#       there (a task, active). After the update: the second's card is not approved, with a readable
#       sentence, and can still be refused (update-old-task-card); the eleventh's task still runs
#       (update-old-task-runs).
#   B8  the way back: a direct created on the twelfth, the eleventh's image put back on the same
#       data: does it start, read, write (update-rollback-measured)? Said as measured: the guide decides
#       between this way back and the backup.
# Uses from rehearse-update.sh: $root $data $project $owner $viewer $old_image, health, compose_for,
# signed_override, up-run.mjs.

measure_api() { # <method> <path> [body] [who]: prints « status body »
  local out code
  out=$(mktemp "$root/measure-XXXX")
  code=$(curl -s -m 20 -o "$out" -w '%{http_code}' -X "$1" -H "x-forwarded-email: ${4:-$owner}" -H 'content-type: application/json' \
    ${3:+--data-binary "$3"} "http://127.0.0.1:18080/mndt-api$2")
  printf '%s %s' "$code" "$(cat "$out")"; rm -f "$out"
}

# The inventory, one line: channels, pending cards, tasks, the roles' file, the notes the owner and the admin read.
measure_inventory() {
  local state channels pending schedules roles notes_owner notes_admin
  state=$(docker exec $project-workbench cat /state/state.json 2>/dev/null)
  channels=$(printf '%s' "$state" | jq '[.channels[]?] | length' 2>/dev/null)
  pending=$(printf '%s' "$state" | jq '[.approvals[]? | select(.state == "pending")] | length' 2>/dev/null)
  schedules=$(printf '%s' "$state" | jq '[.schedules[]?] | length' 2>/dev/null)
  roles=$( [ -f "$data/roles.json" ] && sha256sum < "$data/roles.json" | cut -c1-12 || echo absent)
  notes_owner=$(measure_api GET /memory | cut -d' ' -f2- | jq '[.notes[]?] | length' 2>/dev/null)
  notes_admin=$(measure_api GET /memory '' "$admin" | cut -d' ' -f2- | jq '[.notes[]?] | length' 2>/dev/null)
  echo "channels=$channels pending=$pending schedules=$schedules roles=$roles notes-owner=$notes_owner notes-admin=$notes_admin"
}

# A4: the eleventh's scope card, written in its state as the eleventh wrote them (no turn needed).
measure_before() {
  local lane
  lane=$(docker exec $project-workbench cat /state/state.json | jq -r --arg o "$owner" '[.channels[]? | select(.kind == "solo" and (.members[0] // "") == $o)][0].id // empty')
  [ -z "$lane" ] && lane=$(measure_api GET /channels | cut -d' ' -f2- | jq -r '[.channels[]? | select(.kind == "solo")][0].id // empty')
  # The tasks' channels, made by the eleventh's own API: its general team channel's agent in both,
  # then taken out of the second (as a member would, between the ask and the approval).
  measure_agent=$(docker exec $project-workbench cat /state/state.json | jq -r '[.channels[]? | select(.kind == "team") | .agents[]?][0] // empty')
  measure_kept=$(measure_api POST /channels "{\"name\":\"onzieme-taches\",\"members\":[\"$owner\",\"$viewer\"],\"agents\":[\"$measure_agent\"]}" | cut -d' ' -f2- | jq -r '.channel.id // empty')
  measure_left=$(measure_api POST /channels "{\"name\":\"onzieme-sans-agent\",\"members\":[\"$owner\",\"$viewer\"],\"agents\":[\"$measure_agent\"]}" | cut -d' ' -f2- | jq -r '.channel.id // empty')
  echo "    the tasks' channels: kept $measure_kept, left $measure_left, agent $measure_agent; agent taken out: $(measure_api POST "/channels/$measure_left/agents" "{\"remove\":[\"$measure_agent\"]}" | cut -d' ' -f1)"
  docker stop $project-workbench >/dev/null
  jq --arg lane "$lane" --arg o "$owner" --arg agent "$measure_agent" --arg kept "$measure_kept" --arg left "$measure_left" '
    def task($id; $channel): {
      id: $id, kind: "propose_schedule", title: "Tâche : Relance des impayés", payload: {}, state: "pending",
      requestedBy: $o, channelId: $channel, requestedByAgent: {id: $agent, handle: "assistant"},
      scheduleProposal: {title: "Relance des impayés", instructions: "Fais le point des factures impayées.",
        cadence: {every: "week", days: [1], at: "08:00"}, agentId: $agent,
        destination: {kind: "channel", channelId: $channel}, eurPerRun: 0.4},
      createdAt: "2026-12-20T09:00:00.000Z"};
    .approvals += [{
      id: "apr_eleventh_scope", kind: "propose_memory_scope", title: "Déplacer une note", payload: {}, state: "pending",
      requestedBy: $o, channelId: $lane, requestedByAgent: {id: "agt_eleventh", handle: "assistant"},
      memoryScopeProposal: {noteId: "mem_eleventh", scope: {kind: "group", id: $lane}}, createdAt: "2026-12-20T09:00:00.000Z"},
      task("apr_eleventh_task_kept"; $kept), task("apr_eleventh_task_left"; $left)]' \
    "$data/state.json" > "$root/state.next" && cat "$root/state.next" > "$data/state.json" && rm -f "$root/state.next"
  docker start $project-workbench >/dev/null
  health 80 || echo "the eleventh did not answer again after its cards were written"
  # The first card approved by the eleventh: a task, active, that the twelfth must keep running.
  measure_task=$(curl -s -m 20 -X POST -H "x-forwarded-email: $owner" -H 'content-type: application/json' -H 'x-mndt-shows-proposal: 1' \
    --data-binary '{"decision":"approved"}' http://127.0.0.1:18080/mndt-api/approvals/apr_eleventh_task_kept/decide | jq -r '.schedule.id // empty')
  echo "    the eleventh's task: ${measure_task:-NOT approved}"
  measure_lane=$lane
  measure_inventory_before=$(measure_inventory)
  echo "    before the update: $measure_inventory_before (the eleventh's scope card toward the lane $lane included)"
  # A member's poll of the page: one line per second, « epoch status ».
  ( while :; do printf '%s %s\n' "$(date +%s.%N | cut -c1-14)" "$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H "x-forwarded-email: $viewer" http://127.0.0.1:18080/mndt-api/me)"; sleep 1; done ) \
    > "$root/outage.log" 2>/dev/null &
  measure_poll=$!
}

# B7: the cut a member saw, the data kept, the old card refused cleanly.
measure_after() {
  local ko=0 cut after rejected
  kill "$measure_poll" 2>/dev/null
  cut=$(awk '$2 != 200 { if (from == "") from = $1; last = $1 } $2 == 200 && from != "" { gap = $1 - from; if (gap > max) max = gap; from = "" } END { printf "%.0f", max }' "$root/outage.log")
  echo "OK  update-outage  the longest cut a member saw (/me every second, from the update to the page back): ${cut:-0} s"
  after=$(measure_inventory)
  echo "    after the update: $after"
  local b a
  b=$(printf '%s' "$measure_inventory_before" | sed 's/pending=[0-9]* //'); a=$(printf '%s' "$after" | sed 's/pending=[0-9]* //')
  if [ "$b" = "$a" ] && [ "$(printf '%s' "$after" | sed -n 's/.*pending=\([0-9]*\).*/\1/p')" -ge "$(printf '%s' "$measure_inventory_before" | sed -n 's/.*pending=\([0-9]*\).*/\1/p')" ]; then
    echo "OK  update-data-kept  channels, tasks, roles and notes as before, no pending card lost: $after"
  else
    echo "KO  update-data-kept  before « $measure_inventory_before », after « $after »"; ko=1
  fi
  rejected=$(measure_api POST /approvals/apr_eleventh_scope/decide '{"decision":"rejected","reason":"carte de la onzième"}')
  if [ "${rejected%% *}" = 200 ] && [ "$(printf '%s' "${rejected#* }" | jq -r '.approval.state')" = rejected ]; then
    echo "OK  update-old-scope-card  the eleventh's card toward a lane, refused by its author: 200, rejected"
  else
    echo "KO  update-old-scope-card  « ${rejected:0:200} »"; ko=1
  fi
  # The eleventh's card whose agent left its channel: not approved, said in a sentence, still refusable.
  local approved sentence pending refused
  approved=$(curl -s -m 20 -o "$root/task-left.json" -w '%{http_code}' -X POST -H "x-forwarded-email: $owner" -H 'content-type: application/json' \
    -H 'x-mndt-shows-proposal: 1' --data-binary '{"decision":"approved"}' http://127.0.0.1:18080/mndt-api/approvals/apr_eleventh_task_left/decide)
  sentence=$(jq -r '.error // empty' "$root/task-left.json" 2>/dev/null)
  pending=$(docker exec $project-workbench cat /state/state.json | jq -r '[.approvals[]? | select(.id == "apr_eleventh_task_left")][0].state // empty')
  refused=$(measure_api POST /approvals/apr_eleventh_task_left/decide '{"decision":"rejected","reason":"l agent a quitté le canal"}')
  if [ "$approved" = 400 ] && [ -n "$sentence" ] && ! printf '%s' "$sentence" | grep -qiE 'TypeError|undefined|internal|stack' \
    && [ "$pending" = pending ] && [ "${refused%% *}" = 200 ] && [ "$(printf '%s' "${refused#* }" | jq -r '.approval.state')" = rejected ]; then
    echo "OK  update-old-task-card  the eleventh's task card whose agent left: approval 400 « $sentence », still pending, then refused: 200"
  else
    echo "KO  update-old-task-card  approval $approved « ${sentence:0:160} », state after « $pending », refusal « ${refused:0:160} »"; ko=1
  fi
  # The eleventh's approved task: still active, and run by hand it publishes in its channel.
  local state run ran=0
  state=$(docker exec $project-workbench cat /state/state.json | jq -r --arg t "$measure_task" '[.schedules[]? | select(.id == $t)][0].state // empty')
  run=$(measure_api POST "/schedules/$measure_task/run" '{}' | cut -d' ' -f1)
  if [ "$run" = 202 ]; then
    for _ in $(seq 1 150); do
      ran=$(docker exec $project-workbench cat /state/state.json | jq --arg t "$measure_task" '[.messages[]? | select(.mission.scheduleId == $t and .mission.status == "done")] | length')
      [ "${ran:-0}" -gt 0 ] && break
      sleep 2
    done
  fi
  if [ -n "$measure_task" ] && [ "$state" = active ] && [ "$run" = 202 ] && [ "${ran:-0}" -gt 0 ]; then
    echo "OK  update-old-task-runs  the eleventh's task $measure_task: active after the update, run by hand 202, its result published in its channel"
  else
    echo "KO  update-old-task-runs  task « ${measure_task:-none} », state « $state », run « $run », results done ${ran:-0}"; ko=1
  fi
  return $ko
}

# B8: the way back to the eleventh's image, on the data the twelfth left (a direct among them).
measure_rollback() {
  local direct back listed posted restarts errors general
  direct=$(measure_api POST /directs "{\"members\":[\"$viewer\"]}" | cut -d' ' -f2- | jq -r '.channel.id // empty')
  general=$(measure_api GET /channels | cut -d' ' -f2- | jq -r '[.channels[]? | select(.kind == "team")][0].id // empty')
  compose_for "$old_image"
  signed_override
  node "$here/up-run.mjs" "$root/compose.yml" "$root/compose.override.yml" $project > "$root/rollback-up.log" 2>&1
  back=fails; health 80 && back=answers
  listed=$(measure_api GET /channels | cut -d' ' -f1)
  posted=$(measure_api POST "/channels/$general/messages" '{"text":"après le retour arrière"}' | cut -d' ' -f1)
  restarts=$(docker inspect -f '{{.RestartCount}}' $project-workbench 2>/dev/null)
  errors=$(docker logs --since 2m $project-workbench 2>&1 | grep -ciE 'internal error|unhandled|TypeError|cannot read' || true)
  echo "    the way back: direct ${direct:-not created} on the twelfth; the eleventh's image $back, GET /channels $listed, a message $posted, restarts $restarts, $errors error line(s) in its log"
  # A measure, not a verdict: the guide says which way back to take.
  if [ -n "$direct" ] && [ "$back" = answers ] && [ "$listed" = 200 ] && [ "$posted" = 201 ] && [ "$errors" = 0 ]; then
    echo "OK  update-rollback-measured  the way back works: the eleventh's image runs on the twelfth's data (a direct in it), starts, reads and writes"
  else
    echo "OK  update-rollback-measured  the way back does NOT work as is (image $back, channels $listed, message $posted, $errors error line(s)): restore the backup"
  fi
}
