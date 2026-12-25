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
  # The role table the running workbench reads: in the members service's folder from the version
  # that brings it (read there by the workbench, mounted read-only), in the state before. The file
  # a tenant kept in the state is no longer read once moved: measuring it would be green for nothing.
  local grants
  grants=$(docker exec $project-workbench sh -c 'cat "${DSH_MNDT_GRANTS_FILE:-/state/grants.json}"' 2>/dev/null) || grants=null
  jq -n --argjson s "${state:-null}" --argjson no "${notes_owner:-null}" --argjson na "${notes_admin:-null}" --argjson r "$roles" --argjson g0 "${grants:-null}" '
    def keyed($kind; $list): [($list // [])[] | {key: "\($kind):\(.id)", value: .}];
    (keyed("channel"; $s.channels) + keyed("message"; $s.messages) + keyed("card"; $s.approvals)
      + keyed("task"; $s.schedules) + keyed("agent"; $s.agents)
      + keyed("note-owner"; $no.notes) + keyed("note-admin"; $na.notes)
      + [{key: "grants:file", value: $g0}] + (if $r == null then [] else [{key: "roles:file", value: $r}] end)) | from_entries' > "$1"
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
  direct=$(measure_api POST /directs "{\"members\":[\"$viewer\"]}" | cut -d' ' -f2- | jq -r '.channel.id // empty')
  general=$(measure_api GET /channels | cut -d' ' -f2- | jq -r '[.channels[]? | select(.kind == "team")][0].id // empty')
  # The 14th's two fields the 13th would serve as they are (review C of the 14th), really written
  # by the new version: a personal card asked from a team channel (askedFrom), the turns'
  # reflections (traceReasoningKinds). Then the guide's step, the workbench stopped:
  # rollback-fourteenth.mjs --apply, as the owner of state.json, on the new image.
  local probe uid on_disk fields_before fields_after fields_backup rest_before rest_after stripped dry leaks
  local ids_before ids_after missing stopped running_after tenant_back seed_back posted_back
  local kept_before kept_after backup_mode backup_uid
  # What seed-team.sh of the old version must leave as it is: the agents, channels, skills and tasks
  # of state.json, and the space's settings files (grants, roles, models).
  kept_of() {
    on_disk 'cat /state/state.json' | jq -S '{agents, channels, skills, schedules}' 2>/dev/null | sha256sum | cut -c1-16
    on_disk 'for f in grants.json roles.json model.env; do if [ -f "/state/$f" ]; then sha256sum < "/state/$f"; else echo "$f absent"; fi; done' | cut -c1-16
  }
  probe="rb$(date +%s)"
  local probe_post probe_channel probe_in assistant_id
  # A team channel where @assistant is a member: the first team channel may be one it was taken out
  # of (A4: « onzieme-taches »), where the mention is ignored and no turn runs. Without a coordination
  # (a council or a synthesis would answer otherwise): one turn of @assistant.
  assistant_id=$(docker exec $project-workbench cat /state/state.json 2>/dev/null | jq -r '[.agents[]? | select(.handle == "assistant")][0].id // empty')
  probe_in=$(measure_api GET /channels | cut -d' ' -f2- | jq -r --arg a "$assistant_id" '[.channels[]? | select(.kind == "team" and .coordination == null and ((.agents // []) | index($a)))][0].id // empty')
  probe_channel=$(measure_api GET /channels | cut -d' ' -f2- | jq -c --arg id "$probe_in" '[.channels[]? | select(.id == $id)][0] | {id, kind, name, agents}' 2>/dev/null)
  probe_post=$(measure_api POST "/channels/$probe_in/messages" "{\"text\":\"@assistant sonde-memoire-perso-$probe retiens que je préfère les points du lundi à 9 h\"}" | cut -c1-200)
  for _ in $(seq 1 60); do
    docker exec $project-workbench cat /state/state.json 2>/dev/null | jq -e '[.approvals[]? | select(has("askedFrom"))] | length > 0' >/dev/null 2>&1 && break
    sleep 2
  done
  # The probe's turn ended (its trace written) before the traces are counted: it is the new
  # version's last turn before the way back.
  for _ in $(seq 1 60); do
    docker exec $project-workbench cat /state/state.json 2>/dev/null | jq -e --arg p "sonde-memoire-perso-$probe" \
      '[.messages[]? | select((.text // "") | contains($p)) | .turns[]? | select(.status == "queued" or .status == "running")] | length == 0' >/dev/null 2>&1 && break
    sleep 2
  done
  traced=$(docker exec $project-workbench sh -c 'find /state/traces -type f -name "trn_*.json" 2>/dev/null | wc -l' 2>/dev/null | tr -d ' ')
  # The probe, said whatever its outcome: the POST, the channel and its agents, the turn(s) of the
  # message, the fake model's lines for it, every card it made (kind, scope, askedFrom yes/no).
  echo "    probe sonde-memoire-perso-$probe: POST « $probe_post »; channel $probe_channel"
  docker exec $project-workbench cat /state/state.json 2>/dev/null | jq -r --arg p "sonde-memoire-perso-$probe" --arg m "MEMCARD_$probe" '
    ([.messages[]? | select((.text // "") | contains($p))][0]) as $msg
    | "    probe message: \($msg.id // "absent") in \($msg.channelId // "?"), mentions \($msg.mentions // [] | join(",")), ignored \($msg.mentionsIgnored // [] | map(.handle + " " + .reason) | join(",")), turns: \([$msg.turns[]? | "\(.agentId) \(.status)\(if .reason then " « " + .reason + " »" else "" end)\(if .reasonKind then " (" + .reasonKind + ")" else "" end)"] | join("; "))",
      "    probe cards: \([.approvals[]? | select((.title // "") + ((.memoryProposal.text) // "") | contains($m)) | "\(.kind) \(.state) scope \(.memoryProposal.scope.kind // "?") askedFrom \(if has("askedFrom") then "yes" else "no" end) in \(.channelId // "?")"] | join("; ") | if . == "" then "none" else . end)"' 2>&1 | cut -c1-600
  echo "    fake model: $(docker logs $project-fakellm 2>&1 | grep -a "memcard-[a-z]* $probe\|memcard-result $probe" | tr '\n' ';' | cut -c1-600)"
  on_disk() { docker run --rm -u 0 -v "$data:/state:ro" --entrypoint sh "$new_image" -c "$1" 2>/dev/null; }
  fourteenth_fields() { jq -r '"\([.approvals[]? | select(has("askedFrom"))] | length) \([.messages[]?.turns[]? | select(has("traceReasoningKinds"))] | length)"' 2>/dev/null; }
  rest_of() { jq -S 'del(.approvals[]?.askedFrom) | del(.messages[]?.turns[]?.traceReasoningKinds)' 2>/dev/null | sha256sum | cut -c1-16; }
  # What the members had before the way back, as the API served it (owner): channels, the general
  # channel's messages, notes, cards. After it, the old image must serve every one of them again.
  served_ids() {
    { measure_api GET /channels | cut -d' ' -f2- | jq -r '.channels[]?.id | "channel \(.)"'
      measure_api GET "/channels/$general/messages" | cut -d' ' -f2- | jq -r '(.messages // .)[]?.id | "message \(.)"'
      measure_api GET /memory | cut -d' ' -f2- | jq -r '.notes[]?.id | "note \(.)"'
      measure_api GET '/approvals?state=all' | cut -d' ' -f2- | jq -r '(.approvals // .)[]?.id | "card \(.)"'
    } 2>/dev/null | grep -v ' null$' | sort -u
  }
  ids_before=$(served_ids)
  # A member removed from the page by the new version (the members service): after the way
  # back, the old version must not let them in again (C on #233, point 4).
  local gone_member=operateur@datanalysis.re removed_status removed_after copied_back
  removed_status=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST -H "x-forwarded-email: $owner" -H 'origin: http://127.0.0.1:18080' \
    -H 'content-type: application/json' --data "{\"subject\":\"$gone_member\"}" http://127.0.0.1:18080/mndt-api/members/revoke)
  # DEPLOYMENT.md: services stopped (`docker compose stop`, never `down`): every container of the
  # project stopped, none removed.
  docker ps -q --filter "name=^$project-" | xargs -r docker stop >/dev/null 2>&1
  stopped=$(docker ps -q --filter "name=^$project-" | wc -l | tr -d ' ')
  fields_before=$(on_disk 'cat /state/state.json' | fourteenth_fields)
  rest_before=$(on_disk 'cat /state/state.json' | rest_of)
  uid=$(on_disk 'stat -c %u /state/state.json')
  # The guide's two lines, in its order: the count, then --apply; as the owner of state.json.
  dry=$(docker run --rm -u "${uid:-0}" -v "$data:/state" --entrypoint node "$new_image" /app/packages/host/mndt/deploy/rollback-fourteenth.mjs /state 2>&1 | tr '\n' ';')
  stripped=$(docker run --rm -u "${uid:-0}" -v "$data:/state" --entrypoint node "$new_image" /app/packages/host/mndt/deploy/rollback-fourteenth.mjs /state --apply 2>&1 | tr '\n' ';')
  # The guide's next line: the backup just written, readable by its owner alone.
  docker run --rm -u "${uid:-0}" -v "$data:/state" --entrypoint sh "$new_image" -c 'chmod 600 "$(ls -t /state/state.json.before-rollback-* | head -1)"' 2>/dev/null
  fields_after=$(on_disk 'cat /state/state.json' | fourteenth_fields)
  rest_after=$(on_disk 'cat /state/state.json' | rest_of)
  fields_backup=$(on_disk 'cat "$(ls -t /state/state.json.before-rollback-* | head -1)"' | fourteenth_fields)
  # The backup: there, the owner's, readable by the owner alone (no group nor other bit).
  read -r backup_mode backup_uid <<< "$(on_disk 'stat -c "%a %u" "$(ls -t /state/state.json.before-rollback-* | head -1)"')"
  # The guide's step for the role table: the current one copied back where the old version reads it.
  copied_back=1
  docker run --rm --user 0 --network none -v "$root/data/mndt/datanalysis/members:/m:ro" -v "$data:/state" --entrypoint sh "$new_image" -c \
    'cp /m/grants.json /state/grants.json && chmod 600 /state/grants.json' 2>/dev/null && copied_back=0
  # Then, as DEPLOYMENT.md says, in its order: the old version's create-tenant.sh (same arguments,
  # its routes as phase A wrote them), up -d on its image, its seed-team.sh.
  tenant_back=1 seed_back=1
  { tenant "$old" && MNDT_HOME=$data python3 "$old/llm/render-llm-routes.py" --env-file "$data/model.env"; } > "$root/rollback-tenant.log" 2>&1 && tenant_back=0
  for routes in $(grep -rl "id: agent-default-model" "$data" 2>/dev/null); do
    sed -i "s#config: {provider: scaleway-genapi, model: deepseek-v4.1-flash}#config: {provider: vllm-qwen, model: fake-qwen}#" "$routes"
  done
  sed -i 's#baseURL: https://api.scaleway.ai/[^ ]*#baseURL: http://fakellm:8000/v1#' "$data/home/cordis.patch.yml"
  compose_for "$old_image"
  signed_override
  find "$root" \( -path "$data/home" -o -path "$root/backup" \) -prune -o -exec chmod a+rX {} + 2>/dev/null
  node "$here/up-run.mjs" "$root/compose.yml" "$root/compose.override.yml" $project > "$root/rollback-up.log" 2>&1
  own
  # Just before the old version's seed-team.sh: what it must leave as it is.
  kept_before=$(kept_of | tr '\n' ' ')
  seed "$old" > "$root/rollback-seed.log" 2>&1 && seed_back=0
  back=fails; health 80 && back=answers
  kept_after=$(kept_of | tr '\n' ' ')
  running_after=$(docker inspect -f '{{.Config.Image}}' $project-workbench 2>/dev/null)
  ids_after=$(served_ids)
  missing=$(comm -23 <(printf '%s\n' "$ids_before") <(printf '%s\n' "$ids_after") | grep -c . || true)
  posted_back=$(measure_api POST "/channels/$general/messages" '{"text":"après le retour arrière, avant tout"}' | cut -d' ' -f1)
  # What the old version serves of them now: nothing, on the routes that serve cards and turns.
  leaks=0
  for path in '/approvals?state=all' '/channels' "/channels/$general/messages" '/events' '/journal'; do
    leaks=$((leaks + $(measure_api GET "$path" | grep -o 'askedFrom\|traceReasoningKinds' | wc -l)))
  done
  local askedBefore kindsBefore
  read -r askedBefore kindsBefore <<< "${fields_before:-0 0}"
  local owner_uid counted
  owner_uid=$(on_disk 'stat -c %u /state/state.json')
  counted=$(lines_of "$ids_before")
  if [ "${askedBefore:-0}" -ge 1 ] && [ "${kindsBefore:-0}" -ge 1 ] && [ "$stopped" = 0 ] && [ -n "$uid" ] && [ "$owner_uid" = "$uid" ] \
    && [ "$fields_after" = "0 0" ] && [ "$fields_backup" = "$fields_before" ] && [ -n "$rest_before" ] && [ "$rest_before" = "$rest_after" ] \
    && [ "$backup_uid" = "$uid" ] && [ "$backup_mode" = 600 ] \
    && [ -n "$kept_before" ] && [ "$kept_before" = "$kept_after" ] \
    && [ "$tenant_back" = 0 ] && [ "$seed_back" = 0 ] && [ "$running_after" = "$old_image" ] && [ "$back" = answers ] \
    && [ "${counted:-0}" -ge 4 ] && [ "$missing" = 0 ] && [ "$posted_back" = 201 ] && [ "$leaks" = 0 ]; then
    echo "OK  update-rollback-fourteenth-fields  written by the new version: $askedBefore card(s) with askedFrom, $kindsBefore turn(s) with traceReasoningKinds; all $project containers stopped (running: $stopped); as uid $uid (owner of state.json), count « $dry », --apply « $stripped »; after: $fields_after, the backup $fields_backup (mode $backup_mode, uid $backup_uid), the rest of state.json unchanged ($rest_after); then create-tenant.sh of the old version exit $tenant_back, up -d on $running_after, its seed-team.sh exit $seed_back, agents, channels, skills, tasks and settings unchanged by it ($kept_after); the old image $back, serves the $counted channel(s), message(s), note(s) and card(s) of before ($missing missing), takes a new message ($posted_back), serves the two fields $leaks time(s)"
  else
    echo "KO  update-rollback-fourteenth-fields  written by the new version (askedFrom, traceReasoningKinds): ${fields_before:-unreadable}; containers still running $stopped; uid ${uid:-none} (owner ${owner_uid:-?}); count « ${dry:-not run} », --apply « ${stripped:-not run} »; after: ${fields_after:-unreadable}, the backup ${fields_backup:-absent} (mode ${backup_mode:-?}, uid ${backup_uid:-?}), the rest $rest_before → $rest_after; create-tenant.sh exit $tenant_back, up -d on ${running_after:-nothing}, seed-team.sh exit $seed_back, agents/channels/skills/tasks/settings ${kept_before:-?} → ${kept_after:-?}; the old image $back, $missing of ${counted:-0} object(s) of before missing, a new message $posted_back; the two fields served $leaks time(s)"
  fi
  removed_after=$(measure_api GET /channels '' "$gone_member" | cut -d' ' -f1)
  if [ "$removed_status" = 200 ] && [ "$copied_back" = 0 ] && [ "$removed_after" = 403 ] && [ "$back" = answers ]; then
    echo "OK  update-rollback-removed-stays-out  $gone_member removed by the new version ($removed_status), the table copied back as the guide says, the old version refuses them ($removed_after)"
  else
    echo "KO  update-rollback-removed-stays-out  removal $removed_status, table copied back exit $copied_back, the old version answers them $removed_after (403 expected), old image $back"
  fi
  # E: going up again after the way back, the new create-tenant.sh stops on live/grants.json and
  # says that the connections of people removed meanwhile are not erased, and how to erase them.
  local up_again up_said
  up_said=$(MNDT_ROOT=$root bash "$deploy/create-tenant.sh" datanalysis equipe.datanalysis.re --owner $owner \
    --client-id 00000000-0000-0000-0000-000000000000 --client-secret-file /root/entra_client_secret --no-docker 2>&1 >/dev/null); up_again=$?
  if [ "$up_again" = 1 ] && grep -q 'are not erased' <<<"$up_said" && grep -q 'remove them again' <<<"$up_said"; then
    echo "OK  update-up-again-says-unerased  create-tenant.sh of the new version after the way back: exit $up_again, says what to copy and that the removed people's connections are to be erased by removing them again"
  else
    echo "KO  update-up-again-says-unerased  exit $up_again: $(tr '\n' ' ' <<<"$up_said" | cut -c1-300)"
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
