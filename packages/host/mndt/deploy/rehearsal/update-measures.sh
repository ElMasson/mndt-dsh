# What the update from the eleventh to the twelfth keeps, costs a member, and how it goes back
# (sourced by rehearse-update.sh; the coordination's questions of 22/12, for the guide):
#   A4  before the update: a propose_memory_scope card of the eleventh toward a lane (some are left
#       on the real instance), then the inventory (channels, pending cards, tasks, roles, notes);
#       a member's poll of the page starts, every second;
#   A4  then the preparation checks itself (update-setup): the three cards read by the eleventh's
#       API, the agent and both channels with an id, the task active; else the rehearsal stops there,
#       before the update: a check on an empty preparation can neither pass nor accuse the product;
#   B7  after it: the poll stopped, its longest cut said (update-outage); right after the update,
#       before any check writes, every object of before (channel and its members, message, card, task,
#       agent, note, the grants and roles files) still there, unchanged field by field; a field the twelfth adds is
#       named (update-data-kept); the eleventh's card refused cleanly (update-old-scope-card);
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

# Every object an update must keep, keyed « kind:id », as the instance holds or serves them: the
# channels (their members in them), messages, cards, tasks and agents of state.json, the notes the
# owner and the admin read, the grants file.
measure_objects() { # <file>
  local state notes_owner notes_admin
  state=$(docker exec $project-workbench cat /state/state.json 2>/dev/null)
  notes_owner=$(measure_api GET /memory | cut -d' ' -f2-)
  notes_admin=$(measure_api GET /memory '' "$admin" | cut -d' ' -f2-)
  local roles=null; [ -f "$data/roles.json" ] && roles=$(cat "$data/roles.json")
  jq -n --argjson s "${state:-null}" --argjson no "${notes_owner:-null}" --argjson na "${notes_admin:-null}" --argjson r "$roles" --slurpfile g "$data/grants.json" '
    def keyed($kind; $list): [($list // [])[] | {key: "\($kind):\(.id)", value: .}];
    (keyed("channel"; $s.channels) + keyed("message"; $s.messages) + keyed("card"; $s.approvals)
      + keyed("task"; $s.schedules) + keyed("agent"; $s.agents)
      + keyed("note-owner"; $no.notes) + keyed("note-admin"; $na.notes)
      + [{key: "grants:file", value: $g[0]}] + (if $r == null then [] else [{key: "roles:file", value: $r}] end)) | from_entries' > "$1"
}
# Right after the update (B3), before the checks that write: the objects as the update left them.
measure_snapshot() {
  measure_objects "$root/objects-after.json"
  measure_inventory_after=$(measure_inventory)
  echo "    right after the update: $measure_inventory_after"
}

# A4: the eleventh's scope card, written in its state as the eleventh wrote them (no turn needed).
measure_before() {
  local lane
  lane=$(docker exec $project-workbench cat /state/state.json | jq -r --arg o "$owner" '[.channels[]? | select(.kind == "solo" and (.members[0] // "") == $o)][0].id // empty')
  [ -z "$lane" ] && lane=$(measure_api GET /channels | cut -d' ' -f2- | jq -r '[.channels[]? | select(.kind == "solo")][0].id // empty')
  # The tasks' channels, made by the eleventh's own API: its general team channel's agent in both,
  # then taken out of the second (as a member would, between the ask and the approval).
  measure_agent=$(docker exec $project-workbench cat /state/state.json | jq -r '[.agents[]? | select(.retiredAt == null)][0].id // empty')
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
    "$data/state.json" > "$root/state.next" || die update-setup "the eleventh's cards could not be composed into its state"
  # state.json is the container user's: written in place (same inode) by a throwaway container under
  # its owner; its owner and mode checked before and after.
  local owned_before owned_after
  owned_before=$(stat -c '%u:%g %a' "$data/state.json")
  docker run --rm -i --user "${owned_before%% *}" -v "$data:/live" --entrypoint sh "$old_image" -c 'cat > /live/state.json' < "$root/state.next" \
    || die update-setup "the eleventh's cards could not be written into its state"
  owned_after=$(stat -c '%u:%g %a' "$data/state.json")
  [ "$owned_before" = "$owned_after" ] || die update-setup "state.json was $owned_before, is $owned_after after the cards were written"
  rm -f "$root/state.next"
  docker start $project-workbench >/dev/null
  health 80 || echo "the eleventh did not answer again after its cards were written"
  # The first card approved by the eleventh: a task, active, that the twelfth must keep running.
  measure_task=$(curl -s -m 20 -X POST -H "x-forwarded-email: $owner" -H 'content-type: application/json' -H 'x-mndt-shows-proposal: 1' \
    --data-binary '{"decision":"approved"}' http://127.0.0.1:18080/mndt-api/approvals/apr_eleventh_task_kept/decide | jq -r '.schedule.id // empty')
  echo "    the eleventh's task: ${measure_task:-NOT approved}"
  # The preparation checks itself, through the eleventh's own API: else nothing after it means anything.
  local cards schedules setup=""
  cards=$(measure_api GET '/approvals?state=all' | cut -d' ' -f2- | jq -r '[.approvals[]? | "\(.id)=\(.state)"] | join(" ")' 2>/dev/null)
  schedules=$(measure_api GET /schedules | cut -d' ' -f2- | jq -r --arg t "$measure_task" '[.schedules[]? | select(.id == $t) | .state][0] // empty' 2>/dev/null)
  for want in apr_eleventh_scope=pending apr_eleventh_task_left=pending apr_eleventh_task_kept=approved; do
    case " $cards " in *" $want "*) ;; *) setup="$setup card $want not read;" ;; esac
  done
  [ -n "$measure_agent" ] || setup="$setup no agent;"
  [ -n "$measure_kept" ] && [ -n "$measure_left" ] || setup="$setup a channel without id (kept « $measure_kept », left « $measure_left »);"
  [ "$schedules" = active ] || setup="$setup task « $measure_task » is « $schedules », not active;"
  [ -z "$setup" ] || die update-setup "the preparation is not there, the update is not run:$setup"
  echo "OK  update-setup  the eleventh's API reads its scope card and both task cards (one approved), agent $measure_agent, channels $measure_kept and $measure_left, task $measure_task active"
  measure_lane=$lane
  measure_inventory_before=$(measure_inventory)
  measure_objects "$root/objects-before.json"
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
  after=${measure_inventory_after:-$(measure_inventory)}
  echo "    after the update: $after"
  # Every object of before, right after the update: there, each of its fields unchanged; what the
  # twelfth adds to it is named, not ignored.
  local lost changed added objects
  [ -f "$root/objects-after.json" ] || measure_objects "$root/objects-after.json"
  objects=$(jq 'length' "$root/objects-before.json" 2>/dev/null)
  lost=$(jq -r --slurpfile a "$root/objects-after.json" '[keys[] | select($a[0][.] == null)] | join(" ")' "$root/objects-before.json")
  changed=$(jq -r --slurpfile a "$root/objects-after.json" '. as $b | [keys[] as $k | select($a[0][$k] != null) | ($b[$k] | if type == "object" then keys[] else empty end) as $f | select($a[0][$k][$f] != $b[$k][$f]) | "\($k).\($f)"] | join(" ")' "$root/objects-before.json")
  added=$(jq -r --slurpfile a "$root/objects-after.json" '. as $b | [keys[] as $k | select($a[0][$k] != null and ($b[$k] | type) == "object") | ($a[0][$k] | keys[]) as $f | select($b[$k] | has($f) | not) | "\($k | split(":")[0]).\($f)"] | unique | join(" ")' "$root/objects-before.json")
  echo "    fields the twelfth adds to the objects of before: ${added:-none}"
  if [ "${objects:-0}" -gt 0 ] && [ -z "$lost" ] && [ -z "$changed" ]; then
    echo "OK  update-data-kept  the $objects objects of before (channels and members, messages, cards, tasks, agents, notes, grants, roles) all there right after the update, each unchanged; added fields: ${added:-none}"
  else
    echo "KO  update-data-kept  of ${objects:-0} objects: lost « ${lost:-none} », changed « ${changed:-none} »"; ko=1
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
  if [ "$approved" = 400 ] && [ -n "$sentence" ] && ! grep -iE 'TypeError|undefined|internal|stack' <<<"$sentence" >/dev/null \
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
  local direct back listed posted restarts errors general traced kept traceErrors
  # The turns' traces the new version wrote (drive.mjs ran on it): the way back leaves
  # the folder on the disk, untouched, and the old image, which knows nothing of it,
  # starts and serves beside it.
  traced=$(docker exec $project-workbench sh -c 'find /state/traces -type f -name "trn_*.json" 2>/dev/null | wc -l' 2>/dev/null | tr -d ' ')
  direct=$(measure_api POST /directs "{\"members\":[\"$viewer\"]}" | cut -d' ' -f2- | jq -r '.channel.id // empty')
  general=$(measure_api GET /channels | cut -d' ' -f2- | jq -r '[.channels[]? | select(.kind == "team")][0].id // empty')
  # The 14th's two fields the 13th would serve as they are (review C of the 14th), really written
  # by the new version: a personal card asked from a team channel (askedFrom), the turns'
  # reflections (traceReasoningKinds). Then the guide's step, the workbench stopped:
  # rollback-fourteenth.mjs --apply, as the owner of state.json, on the new image.
  local probe uid on_disk fields_before fields_after fields_backup rest_before rest_after stripped leaks
  probe="rb$(date +%s)"
  measure_api POST "/channels/$general/messages" "{\"text\":\"@assistant sonde-memoire-perso-$probe retiens que je préfère les points du lundi à 9 h\"}" >/dev/null
  for _ in $(seq 1 60); do
    docker exec $project-workbench cat /state/state.json 2>/dev/null | jq -e '[.approvals[]? | select(has("askedFrom"))] | length > 0' >/dev/null 2>&1 && break
    sleep 2
  done
  on_disk() { docker run --rm -u 0 -v "$data:/state:ro" --entrypoint sh "$new_image" -c "$1" 2>/dev/null; }
  fourteenth_fields() { jq -r '"\([.approvals[]? | select(has("askedFrom"))] | length) \([.messages[]?.turns[]? | select(has("traceReasoningKinds"))] | length)"' 2>/dev/null; }
  rest_of() { jq -S 'del(.approvals[]?.askedFrom) | del(.messages[]?.turns[]?.traceReasoningKinds)' 2>/dev/null | sha256sum | cut -c1-16; }
  docker stop $project-workbench >/dev/null 2>&1
  fields_before=$(on_disk 'cat /state/state.json' | fourteenth_fields)
  rest_before=$(on_disk 'cat /state/state.json' | rest_of)
  uid=$(on_disk 'stat -c %u /state/state.json')
  stripped=$(docker run --rm -u "${uid:-0}" -v "$data:/state" --entrypoint node "$new_image" /app/packages/host/mndt/deploy/rollback-fourteenth.mjs /state --apply 2>&1 | tr '\n' ';')
  fields_after=$(on_disk 'cat /state/state.json' | fourteenth_fields)
  rest_after=$(on_disk 'cat /state/state.json' | rest_of)
  fields_backup=$(on_disk 'cat "$(ls -t /state/state.json.before-rollback-* | head -1)"' | fourteenth_fields)
  compose_for "$old_image"
  signed_override
  node "$here/up-run.mjs" "$root/compose.yml" "$root/compose.override.yml" $project > "$root/rollback-up.log" 2>&1
  back=fails; health 80 && back=answers
  # What the old version serves of them now: nothing, on the routes that serve cards and turns.
  leaks=0
  for path in '/approvals?state=all' '/channels' "/channels/$general/messages" '/events' '/journal'; do
    leaks=$((leaks + $(measure_api GET "$path" | grep -o 'askedFrom\|traceReasoningKinds' | wc -l)))
  done
  local askedBefore kindsBefore
  read -r askedBefore kindsBefore <<< "${fields_before:-0 0}"
  if [ "${askedBefore:-0}" -ge 1 ] && [ "${kindsBefore:-0}" -ge 1 ] && [ "$fields_after" = "0 0" ] && [ "$fields_backup" = "$fields_before" ] \
    && [ -n "$rest_before" ] && [ "$rest_before" = "$rest_after" ] && [ "$back" = answers ] && [ "$leaks" = 0 ]; then
    echo "OK  update-rollback-fourteenth-fields  written by the new version: $askedBefore card(s) with askedFrom, $kindsBefore turn(s) with traceReasoningKinds; the workbench stopped, rollback-fourteenth.mjs: « $stripped »; after: $fields_after, the backup $fields_backup, the rest of state.json unchanged ($rest_after); the old image $back and serves them $leaks time(s)"
  else
    echo "KO  update-rollback-fourteenth-fields  written by the new version (askedFrom, traceReasoningKinds): ${fields_before:-unreadable}; « ${stripped:-not run} »; after: ${fields_after:-unreadable}, the backup ${fields_backup:-absent}, the rest $rest_before → $rest_after; the old image $back and serves them $leaks time(s)"
  fi
  listed=$(measure_api GET /channels | cut -d' ' -f1)
  posted=$(measure_api POST "/channels/$general/messages" '{"text":"après le retour arrière"}' | cut -d' ' -f1)
  restarts=$(docker inspect -f '{{.RestartCount}}' $project-workbench 2>/dev/null)
  errors=$(docker logs --since 2m $project-workbench 2>&1 | grep -ciE 'internal error|unhandled|TypeError|cannot read' || true)
  kept=$(docker exec $project-workbench sh -c 'find /state/traces -type f -name "trn_*.json" 2>/dev/null | wc -l' 2>/dev/null | tr -d ' ')
  traceErrors=$(docker logs --since 2m $project-workbench 2>&1 | grep -ci 'traces' || true)
  echo "    the way back: direct ${direct:-not created} on the twelfth; the eleventh's image $back, GET /channels $listed, a message $posted, restarts $restarts, $errors error line(s) in its log"
  # A verdict: the traces' folder stays, and does not trouble the old image.
  if [ "${traced:-0}" -ge 1 ] && [ "$kept" = "$traced" ] && [ "$back" = answers ] && [ "$listed" = 200 ] && [ "$traceErrors" = 0 ]; then
    echo "OK  update-rollback-traces  $traced trace(s) written by the new version, $kept on the disk after the way back; the old image answers, GET /channels $listed, no log line names the traces"
  else
    echo "KO  update-rollback-traces  traces before the way back ${traced:-none}, after ${kept:-none}; the old image $back, GET /channels $listed, $traceErrors log line(s) naming the traces"
  fi
  # A measure, not a verdict: the guide says which way back to take.
  if [ -n "$direct" ] && [ "$back" = answers ] && [ "$listed" = 200 ] && [ "$posted" = 201 ] && [ "$errors" = 0 ]; then
    echo "OK  update-rollback-measured  the way back works: the eleventh's image runs on the twelfth's data (a direct in it), starts, reads and writes"
  else
    echo "OK  update-rollback-measured  the way back does NOT work as is (image $back, channels $listed, message $posted, $errors error line(s)): restore the backup"
  fi
}
