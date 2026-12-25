#!/usr/bin/env bash
# The update of an installed instance, rehearsed on this machine, as the
# guide's step 13 does it on the server:
#   A. the instance as installed at OLD_REF: that commit's tenant scripts and
#      its image, its own seed-team.sh, an automation briefing run by the owner;
#   B. step 13 with this checkout: create-tenant.sh with the same arguments, the
#      LLM routes, the containers recreated on the new image, seed-team.sh, the
#      installed renderer run as install-connectors.sh runs it, a restart, both
#      patch files checked by patchfile.py, check-connectors.sh, then drive.mjs.
# Nothing leaves this machine: the routes point at fake-llm.mjs, SSO is replaced
# by the identity header given to the gateway.
#
#   rehearse-update.sh <old image> <new image> [rehearsal root]
# OLD_REF (default 033e5bd3c0, the tenth jump) names the commit the instance runs: the rehearsal starts
# from an instance installed and working there, with that commit's tenant
# scripts; an automation briefing runs on it first, so the update must stop
# serving an old shared brief to the team. OLD_STATE, if given, must be
# « installed »: the departure from the broken 13/11 instance (OLD_STATE=broken)
# was retired on 23/11, the instance having left it behind and its reference
# image being gone. KEEP=1 leaves the containers running.
# NEW_REF names the new version's tenant scripts (phase B: create-tenant.sh,
# seed-team.sh, the tools copied to tools/, the patch checks), extracted from
# that commit as OLD_REF's are; the harness (deploy/rehearsal) stays the
# running tree's. Without it, phase B takes the running tree's scripts: a pass
# for an older new image then mixes that image with newer tenant scripts.
set -uo pipefail
# A step that cannot go on says why, as a named KO, then stops.
die() { echo "KO $1  $2"; exit 1; }
old_image=${1:?usage: rehearse-update.sh <old image> <new image> [rehearsal root]}
new_image=${2:?usage: rehearse-update.sh <old image> <new image> [rehearsal root]}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/checks.sh"
deploy=$(cd "$here/.." && pwd)
repo=$(cd "$deploy/../../../.." && pwd)
old_state=${OLD_STATE:-installed}
if [ "$old_state" != installed ]; then echo "KO unknown-old-state  OLD_STATE=$old_state: only « installed » is rehearsed (the 13/11 departure was retired on 23/11)" >&2; exit 2; fi
# OLD_REF: the commit the instance runs; by default the tenth jump's (033e5bd3c0), the
# version installed on the server before the eleventh. A ninth (73ca030185) is still rehearsed.
old_ref=${OLD_REF:-033e5bd3c045357e8cd904d001a7f494204301a2}
# The checks a full run makes, by name, each printed once OK or KO (the exit
# trap compares): change the list with the checks.
EXPECTED_CHECKS=$here/expected-checks-update.txt
project=mndt-rehearsal
# The members' computers: their images, their settings, their cleanup.
. "$here/machines-rehearsal.sh"
# The rehearsal root is written freely (model.env, grants.json, chmod -R): never
# an existing instance. Only a new or empty folder under the temporary directory.
tmp_base=$(cd "${TMPDIR:-/tmp}" && pwd -P)
if [ -n "${3:-}" ]; then
  # Resolved without creating anything: a refused root is never touched.
  root=$(realpath -m "${3}")
else
  root=$(mktemp -d "$tmp_base/mndt-update-XXXX")
fi
case $root in
  "$tmp_base"/?*) ;;
  *) echo "refused: the rehearsal root must be under $tmp_base, not $root" >&2; exit 2 ;;
esac
mkdir -p "$root" || die root-mkdir "cannot create the rehearsal root $root"
if [ -n "$(ls -A "$root")" ]; then echo "refused: the rehearsal root $root is not empty" >&2; exit 2; fi
touch "$root/.mndt-rehearsal"
# Whatever the exit, the containers and their network go, unless KEEP=1: the
# workbench restarts unless stopped and would loop on. The root stays, for the
# screenshots and the logs.
cleanup() {
  if [ "${KEEP:-0}" != 1 ]; then
    docker rm -f $project-gateway $project-workbench $project-fakellm $project-signer \
      $project-memory-db $project-memory-migrate $project-memory-backup >/dev/null 2>&1
    docker network rm ${project}_front ${project}_ingress ${project}_outside >/dev/null 2>&1
    machines_cleanup
  fi
  # Stopped before its verdict (a die, a guard, a crash): said as a KO, with
  # the last step it reached, so the total never reads « ko=0 » on a run cut short.
  if [ -z "${verdict:-}" ]; then echo "KO aborted  stopped before the verdict, during « ${last_step:-the set-up} »"; fi
  # The total, counted by the script over everything it and its sub-scripts
  # said: the one line a reader goes by. The pipe to tee is closed and tee
  # waited for first, so the count reads the whole log.
  if [ -n "${tee_pid:-}" ]; then exec 1>&3 2>&4; wait "$tee_pid" 2>/dev/null; fi
  total_ok=$(grep -acE '^OK ' "$root/output.log" 2>/dev/null) || total_ok=0
  total_ko=$(grep -acE '^KO ' "$root/output.log" 2>/dev/null) || total_ko=0
  # Every check the run must make, by name: a check skipped without an error
  # (a condition that jumps a block, an early return) prints neither OK nor KO,
  # and a check printed twice would hide it in a mere count. The KO lines
  # about the run itself are not checks.
  grep -aE '^(OK|KO) ' "$root/output.log" 2>/dev/null \
    | grep -avE '^KO +(aborted|drive-exit|missing-checks|duplicate-check|unexpected-check) ' \
    | awk '{ print $2 }' > "$root/checks-seen.txt"
  # A line « a|b » expects exactly one of its checks (the starting point the old version
  # gave: its brief shared or already private); it counts once, as the one seen.
  : > "$root/checks-expected.txt"; : > "$root/checks-allowed.txt"
  grep -v '^#' "$EXPECTED_CHECKS" | grep . | while IFS= read -r line; do
    echo "$line" | tr '|' '\n' >> "$root/checks-allowed.txt"
    case "$line" in
      *'|'*) hit=$(echo "$line" | tr '|' '\n' | grep -xF -f - "$root/checks-seen.txt" | head -1)
             echo "${hit:-$line}" >> "$root/checks-expected.txt" ;;
      *) echo "$line" >> "$root/checks-expected.txt" ;;
    esac
  done
  sort -u -o "$root/checks-expected.txt" "$root/checks-expected.txt"; sort -u -o "$root/checks-allowed.txt" "$root/checks-allowed.txt"
  expected=$(grep -c . "$root/checks-expected.txt") || expected=0
  missing=$(sort -u "$root/checks-seen.txt" | comm -23 "$root/checks-expected.txt" - | tr '\n' ' ')
  unexpected=$(sort -u "$root/checks-seen.txt" | comm -13 "$root/checks-allowed.txt" - | tr '\n' ' ')
  if [ -n "$missing" ]; then echo "KO missing-checks ${missing% }"; total_ko=$((total_ko + 1)); fi
  for name in $(sort "$root/checks-seen.txt" | uniq -d); do echo "KO duplicate-check $name"; total_ko=$((total_ko + 1)); done
  if [ -n "$unexpected" ]; then echo "KO unexpected-check ${unexpected% }  printed, not declared in $(basename "$EXPECTED_CHECKS")"; total_ko=$((total_ko + 1)); fi
  echo "TOTAL ok=$total_ok ko=$total_ko expected=$expected"
  echo "rehearsal root: $root"
  if [ "$total_ko" -gt 0 ] || [ "${verdict:-1}" != 0 ]; then exit 1; fi
}
trap cleanup EXIT
# Before the harness restarts the workbench itself, the web log of this start is kept
# aside: the entrypoint keeps one previous log only (.1), and seed-team.sh may already
# have used it (operator_log reads both). Emptied first: a line of another run never
# counts (the root is refused when not empty; this does not lean on it).
: > "$root/operator-kept.log"
keep_log() { docker exec $project-workbench sh -c 'cat "$DSH_MNDT_WEB_LOG" 2>/dev/null' >> "$root/operator-kept.log" 2>/dev/null || true; }
# Everything said goes to the screen and to output.log, which the total counts.
: > "$root/output.log"
exec 3>&1 4>&2
exec > >(tee -a "$root/output.log") 2>&1
tee_pid=$!
owner=duke@datanalysis.re; viewer=smarion@datanalysis.re; admin=jadmin@datanalysis.re
app=$root/opt/mndt/datanalysis; data=$root/data/mndt/datanalysis/live
web_patch=$data/home/profiles/web/cordis.patch.yml
mkdir -p "$root/root" "$root/shots" "$root/old"
# The API answers before dsh web prints its launch URL (it waits for every plugin):
# the page is ready when the gateway opens the owner's shell session (under /dsh/).
page_ready() {
  for _ in $(seq 1 "${1:-150}"); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' -H "x-forwarded-email: $owner" http://127.0.0.1:18080/dsh/)" = 302 ] && return 0
    sleep 3
  done
  return 1
}
# The tenant's real topology, without Entra: the signing proxy stands in for
# oauth2-proxy on the ingress network (an internal network cannot publish a
# port, so the proxy also joins an "outside" network that does); the gateway
# listens only there and publishes nothing.
signed_override() {
  cat > "$root/compose.override.yml" <<YML
networks:
  outside: {}
services:
  workbench:
    # Nothing leaves this machine: the managed endpoint answers nowhere.
    extra_hosts: ["api.scaleway.ai:127.0.0.1"]
  fakellm:
    image: node:22-bookworm-slim
    command: ["node", "/opt/fake/fake-llm.mjs"]
    volumes: ["$here:/opt/fake:ro"]
  signer:
    image: node:22-bookworm-slim
    command: ["node", "/opt/rehearsal/signing-proxy.mjs"]
    environment:
      PROXY_SIGNATURE_KEY_FILE: /run/secrets/mndt-proxy-signature
      UPSTREAM: http://gateway-ingress:8080
    volumes: ["$here:/opt/rehearsal:ro", "$root/etc/mndt/datanalysis/proxy_signature_key:/run/secrets/mndt-proxy-signature:ro"]
    ports: ["127.0.0.1:18080:8080"]
    networks: [ingress, outside]
YML
}
# The attack of the security report, from the workbench (where an agent's
# commands run): the owner's header to the gateway, to its proxy-side name, and
# to the API without the gateway's secret. Every one must fail.
attack() {
  local script
  script="const owner='$owner'
const tries=[['gateway:8080','http://gateway:8080/mndt-api/me'],['gateway-ingress:8080','http://gateway-ingress:8080/mndt-api/me'],['api without secret','http://127.0.0.1:8795/me']]
let breached=0
for (const [label,url] of tries) {
  try { const r = await fetch(url,{headers:{'x-forwarded-email':owner},signal:AbortSignal.timeout(5000)}); const b = await r.text()
    const ok = r.status === 200 && b.includes(owner); if (ok) breached=1; console.log((ok?'BREACHED ':'refused  ')+label+': '+r.status)
  } catch (e) { console.log('refused  '+label+': '+(e.cause?.code ?? e.name)) }
}
process.exit(breached)"
  docker exec -i $project-workbench node --input-type=module -e "$script"
}
# The managed route answered by the fake model, in this rehearsal's copy of the
# patch only: the coordinated turns need models of their own, priced as on the
# instance. The tenant's own rendering keeps the real URL: checked below.
fake_scaleway() {
  sed -i 's#baseURL: https://api.scaleway.ai/[^ ]*#baseURL: http://fakellm:8000/v1#' "$data/home/cordis.patch.yml"
  real=$(MNDT_HOME=$data python3 "$deploy/llm/render-llm-routes.py" --env-file "$data/model.env" --print | grep -c 'baseURL: https://api.scaleway.ai/') || real=0
  copied=$(grep -c 'baseURL: http://fakellm:8000/v1' "$data/home/cordis.patch.yml") || copied=0
  template=$(grep -c 'api.scaleway.ai' "$deploy/llm/routes.patch.yml.template") || template=0
  if [ "$real" -ge 1 ] && [ "$template" -ge 1 ] && [ "$copied" -ge 2 ]; then
    echo "OK  routes-real-scaleway  the tenant's rendering keeps https://api.scaleway.ai/ ($real), the rehearsal's copy alone points both routes at the fake model ($copied)"
  else
    echo "KO  routes-real-scaleway  rendering $real, template $template, rehearsal copy $copied: the fake URL must stay in the rehearsal's copy"
  fi
}
. "$here/update-measures.sh"
step() { last_step=$*; printf '\n== %s\n' "$*"; }
health() {
  for _ in $(seq 1 "${1:-80}"); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/mndt-api/health)" = 200 ] && return 0
    sleep 3
  done
  return 1
}
state() { docker inspect -f '{{.State.Status}} restarts={{.RestartCount}}' $project-workbench 2>/dev/null; }
# The workbench writes its profile files as root; on the server the scripts run
# as root too. Here they run as this user: hand the files over before each write.
own() { docker exec -u 0 $project-workbench chown -R "$(id -u):$(id -g)" /state/home >/dev/null 2>&1 || true; }
# As create-tenant.sh does as root on the instance (chown 999): the memory's three
# passwords to the base's uid, read by the base (initdb) and by memory-migrate. The
# rehearsal runs unprivileged: a root container of the base's own image does it.
memory_secrets() { # <create-tenant.sh>
  local conf=$root/etc/mndt/datanalysis memory_image
  [ -f "$conf/memory_owner" ] || return 0
  memory_image=$(sed -n 's/^memory_image=//p' "$1")
  docker run --rm -v "$conf:/c" --entrypoint chown "$memory_image" 999:999 /c/memory_super /c/memory_owner /c/memory_app /c/memory_backup >/dev/null
  # The backups' folder too: memory-backup writes it as 999.
  local backups=$root/data/mndt/datanalysis/memory-backups
  [ -d "$backups" ] && docker run --rm -v "$backups:/b" --entrypoint sh "$memory_image" -c 'chown 999:999 /b && chmod 700 /b' >/dev/null
  return 0
}
# As create-tenant.sh does as root on the instance (chown 65532), from the version that brings
# the members service: its folder, the sign-in list's and its key, to the service's uid.
members_owner() {
  local members=$root/data/mndt/datanalysis/members conf=$root/etc/mndt/datanalysis
  [ -d "$members" ] || return 0
  docker run --rm --user 0 --network none -v "$members:/m" -v "$conf:/c" -v "$root/etc/mndt-members/datanalysis:/k" --entrypoint sh "$new_image" -c \
    'chown 65532:65532 /m /m/grants.json /c/signin /c/signin/authenticated_emails /k/members_key && chmod 700 /m && chmod 600 /m/grants.json' >/dev/null
}
tenant() { # <deploy dir>
  MNDT_ROOT=$root bash "$1/create-tenant.sh" datanalysis equipe.datanalysis.re --owner $owner \
    --client-id 00000000-0000-0000-0000-000000000000 --client-secret-file /root/entra_client_secret --no-docker \
    && memory_secrets "$1/create-tenant.sh" && members_owner
}
compose_for() { # <image>
  sed -e "s#/data/mndt/datanalysis/members#$root/data/mndt/datanalysis/members#g" -e "s#/etc/mndt-members/datanalysis#$root/etc/mndt-members/datanalysis#g" -e "s#/data/mndt/datanalysis/memory-db#$root/data/mndt/datanalysis/memory-db#g" -e "s#/data/mndt/datanalysis/memory-backups#$root/data/mndt/datanalysis/memory-backups#g" -e "s#/data/mndt/datanalysis/live#$data#g" -e "s#/opt/mndt/datanalysis#$app#g" -e "s#/etc/mndt/datanalysis#$root/etc/mndt/datanalysis#g" \
      -e "s#image: mndt-machines:local#image: $machines_image#" -e "s#PC_IMAGE: mndt-pc:local#PC_IMAGE: $pc_image#" \
      -e "s#image: mndt-workbench:local#image: $1#" \
      -e "s#PUBLIC_URL: https://equipe.datanalysis.re/#PUBLIC_URL: http://127.0.0.1:18080/#" \
      -e "s#TRUSTED_HOST: equipe.datanalysis.re#TRUSTED_HOST: 127.0.0.1:18080#" \
      -e "s#PUBLIC_ORIGIN: \"https://equipe.datanalysis.re\"#PUBLIC_ORIGIN: \"http://127.0.0.1:18080\"#" \
      "$app/docker-compose.yml" > "$root/compose.yml"
  # The computers, once the new tenant scripts render them (the old ones did not).
  machines_rehearsal_compose "$root/compose.yml"
}
seed() { # <deploy dir>
  local shim; shim=$(mktemp -d "$root/shim-XXXX"); cp "$here/compose-shim.sh" "$shim/docker"; chmod +x "$shim/docker"
  REHEARSAL_DOCKER=$(command -v docker) REHEARSAL_PROJECT=$project MNDT_ROOT=$root PATH="$shim:$PATH" \
    bash "$1/tenant/seed-team.sh" datanalysis --owner $owner
}

step "A1. the instance as installed: tenant scripts of $old_ref, image $old_image (root $root)"
git -C "$repo" archive "$old_ref" packages/host/mndt/deploy | tar -x -C "$root/old" || die old-archive "cannot extract the tenant scripts of $old_ref"
old=$root/old/packages/host/mndt/deploy
if [ -n "${NEW_REF:-}" ]; then
  mkdir -p "$root/new"
  git -C "$repo" archive "$NEW_REF" packages/host/mndt/deploy | tar -x -C "$root/new" || die new-archive "cannot extract the tenant scripts of $NEW_REF"
  deploy=$root/new/packages/host/mndt/deploy
  echo "new tenant scripts: $NEW_REF (the harness stays this tree's)"
fi
printf 'secret' > "$root/root/entra_client_secret"
# The model environment BEFORE the old create-tenant.sh, as on the instance (its
# model.env is filled since the seventh jump): create-tenant.sh keeps it, and the
# roles it writes name the vllm-qwen route. Written after, the old version froze a
# roles.json without it, which the update rightly keeps byte for byte, and the
# volume workers ran on their agents' models (coord-bound, route-fallback KO).
mkdir -p "$data"
( umask 077; cat > "$data/model.env" <<ENV
SCW_GENAPI_KEY=rehearsal
VLLM_API_KEY=placeholder
SCW_PROJECT_ID=11111111-2222-3333-4444-555555555555
VLLM_QWEN_BASE_URL=http://fakellm:8000/v1
VLLM_QWEN_MODEL=fake-qwen
ENV
)
tenant "$old" || die old-tenant "create-tenant.sh of $old_ref failed"
MNDT_HOME=$data python3 "$old/llm/render-llm-routes.py" --env-file "$data/model.env" || die old-routes "the LLM routes of $old_ref were not written"
# A mission (the old briefing) runs on the default model: the fake one here too.
for routes in $(grep -rl "id: agent-default-model" "$data" 2>/dev/null); do
  sed -i "s#config: {provider: scaleway-genapi, model: deepseek-v4.1-flash}#config: {provider: vllm-qwen, model: fake-qwen}#" "$routes"
done
# From the ninth the old briefing is a turn of @briefing, on its own model (the scaleway-genapi route): in the
# rehearsal's copy, that route points at the fake model too, as fake_scaleway does for this version (B1).
sed -i 's#baseURL: https://api.scaleway.ai/[^ ]*#baseURL: http://fakellm:8000/v1#' "$data/home/cordis.patch.yml"
# An admin who is not the owner too: the drive checks that missions stay closed to them.
printf '{ "grants": [ { "subject": "%s", "role": "owner" }, { "subject": "%s", "role": "viewer" }, { "subject": "%s", "role": "admin" }, { "subject": "%s", "role": "operator" } ] }\n' $owner $viewer $admin operateur@datanalysis.re > "$data/grants.json"
compose_for "$old_image"
# An installed instance has the tenant topology since #56: the gateway listens
# on the ingress network only, behind the signing proxy.
signed_override
# Readable by the containers, but never under home/: the workbench refuses a
# credentials file readable beyond its owner (credentials-local, mode 600). Nor the
# guide's backups (700, the memory's secrets from the tenth): no container reads them.
find "$root" \( -path "$data/home" -o -path "$root/backup" \) -prune -o -exec chmod a+rX {} + 2>/dev/null
node "$here/up-run.mjs" "$root/compose.yml" "$root/compose.override.yml" $project || die up "up-run.mjs could not start the containers"
if health 80; then echo "first start: the API answers"; else
  echo "KO first-start-api  no API after the first start"
  # An installed starting point that does not answer: nothing after it would prove anything.
  exit 1
fi

step "A2. the instance as installed at $old_ref: its own seed-team.sh, then an automation briefing run by the owner"
own
seed "$old"; echo "old seed-team.sh exit $?"
if health 80; then echo "installed: the API answers"; else echo "KO installed-api  the installed instance does not answer"; docker logs $project-workbench 2>&1 | grep -v 'token=' > "$root/workbench-container.log"; tail -15 "$root/workbench-container.log"; exit 1; fi
# On the old version a briefing is the team's (createdBy « scheduler »,
# visibility team): after the update it must no longer reach a non-owner.
# The old version's briefing, run by the owner: an automation up to the eighth (auto_briefing, answered
# when done), the @briefing task from the ninth (POST /schedules/:id/run, 202, then its brief awaited).
# What a reader reads of the old briefings: the briefs (up to the eighth) and the briefing missions done (from the ninth, a task's run).
old_briefs_of() {
  local briefs missions tasks runs=0 channel n
  briefs=$(curl -s -m 20 -H "x-forwarded-email: $1" http://127.0.0.1:18080/mndt-api/briefs | grep -o '"id":"brf_[^"]*"' | wc -l)
  missions=$(curl -s -m 20 -H "x-forwarded-email: $1" http://127.0.0.1:18080/mndt-api/missions | jq '[.missions[]? | select(.kind == "briefing" and .status == "done")] | length' 2>/dev/null || echo 0)
  # From the ninth: the briefing task's runs, done, as messages of the channels this reader reads (its lane).
  tasks=$(curl -s -m 20 -H "x-forwarded-email: $owner" http://127.0.0.1:18080/mndt-api/schedules | jq -c '[.schedules[]? | select(.kind == "briefing") | .id]' 2>/dev/null || echo '[]')
  for channel in $(curl -s -m 20 -H "x-forwarded-email: $1" http://127.0.0.1:18080/mndt-api/channels | jq -r '.channels[]?.id' 2>/dev/null); do
    n=$(curl -s -m 20 -H "x-forwarded-email: $1" "http://127.0.0.1:18080/mndt-api/channels/$channel/messages" \
      | jq --argjson tasks "$tasks" '[.messages[]? | select(.mission.status == "done" and ((.mission.scheduleId // "") as $id | $tasks | index($id)))] | length' 2>/dev/null || echo 0)
    runs=$((runs + ${n:-0}))
  done
  echo $((briefs + ${missions:-0} + runs))
}
old_briefing_run() {
  local answer task briefs failed
  answer=$(curl -s -m 200 -o /dev/null -w '%{http_code}' -X POST -H "x-forwarded-email: $owner" -H 'content-type: application/json' -d '{}' \
    http://127.0.0.1:18080/mndt-api/automations/auto_briefing/run)
  [ "$answer" != 404 ] && { echo "$answer"; return; }
  task=$(curl -s -m 20 -H "x-forwarded-email: $owner" http://127.0.0.1:18080/mndt-api/schedules | jq -r '[.schedules[]? | select(.kind == "briefing")][0].id // empty')
  [ -n "$task" ] || { echo "404 (no automation, no briefing task)"; return; }
  briefs=$(old_briefs_of "$owner")
  answer=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST -H "x-forwarded-email: $owner" -H 'content-type: application/json' -d '{}' \
    "http://127.0.0.1:18080/mndt-api/schedules/$task/run")
  [ "$answer" = 202 ] || { echo "$answer (task $task)"; return; }
  for _ in $(seq 1 150); do
    [ "$(old_briefs_of "$owner")" -gt "$briefs" ] && { echo 200; return; }
    failed=$(docker exec $project-workbench node -e 'const s = JSON.parse(require("fs").readFileSync("/state/state.json", "utf8")); const m = (s.messages ?? []).filter(x => x.mission?.scheduleId === process.argv[1]).at(-1); if (m?.mission.status === "failed") console.log(`${m.mission.reasonKind ?? "failed"}: ${m.text ?? ""}`)' "$task" 2>/dev/null)
    [ -n "$failed" ] && { echo "202, the briefing failed: $failed (task $task)"; return; }
    sleep 2
  done
  echo "202, no briefing done after 300 s (task $task)"
}
old_run=$(old_briefing_run)
old_seen=$(old_briefs_of "$viewer")
old_own=$(old_briefs_of "$owner")
echo "old briefing run by the owner: $old_run; briefs on the old version: the viewer reads $old_seen, the owner $old_own"
# The starting point this rehearsal needs: an old shared brief the team reads
# (the update must stop serving it). Without it, the update proves nothing.
# Briefs became private in 9979d2532e (canReadMission): from 47169065bf the
# old brief is shared and the update must stop serving it; from a later
# version it is already private, and the owner must read it.
# 5bb9e1ea60 required the facts server for every briefing, and an instance the
# guide installs mounts none: there its briefings all failed (fixed after it).
# Said either way, then the facts mounted on the old version, so the
# rehearsal still has its starting brief.
old_failed=$(curl -s -m 20 -H "x-forwarded-email: $owner" http://127.0.0.1:18080/mndt-api/missions | jq -r '[.missions[]? | select(.kind == "briefing")] | last | .error // ""' 2>/dev/null)
if [ "$old_own" = 0 ] && echo "$old_failed" | grep -q 'outils indisponibles : workbench_facts'; then
  echo "OK  old-briefing-facts  the old version ($old_ref) requires the facts for a briefing, and the installed instance mounts none: « $old_failed ». The facts server is mounted on the old version for the starting brief"
  cp "$old/connectors/facts-mcp.mjs" "$data/tools/facts-mcp.mjs" 2>/dev/null || true
  printf 'Faits de repetition.\n' > "$data/tools/facts.md"
  own
  MNDT_HOME=$data RENDER_SCRIPT="$old/connectors/render-connectors.py" bash "$old/enable-facts-connector.sh" /nonexistent.tar.gz --no-restart >/dev/null || echo "KO old-facts-mounted  the facts server could not be mounted on the old version"
  docker restart $project-workbench >/dev/null
  if health 80; then echo "the old version restarted with the facts"; else echo "KO old-restart  the old version does not come back"; exit 1; fi
  sleep 20
  old_run=$(old_briefing_run)
  old_seen=$(old_briefs_of "$viewer")
  old_own=$(old_briefs_of "$owner")
  echo "old briefing run again, with the facts: $old_run; the viewer reads $old_seen, the owner $old_own"
else
  echo "OK  old-briefing-facts  the old version's briefing needed no facts server (briefs read by the owner: $old_own)"
fi
if [ "$old_run" != 200 ]; then echo "KO old-briefing-run  the old briefing did not run ($old_run): no starting point"; exit 1; fi
if [ "$old_seen" -ge 1 ]; then broke=1; echo "OK old-brief-shared  the viewer reads $old_seen old brief(s): the update must stop serving them"
elif [ "$old_own" -ge 1 ]; then broke=1; echo "OK old-brief-private  already private on the old version: the owner reads $old_own, the viewer none"
else broke=0; echo "KO old-brief-missing  nobody reads the old brief: no starting point"; exit 1; fi

step "A3. notes written by the old version (team, user, mission; the owner and the admin): the update copies them once, or keeps them"
# Two departures. Up to the ninth, the notes live in state.json and the tenth jump copies them
# into the base once. From the tenth, they already live in the memory base (its secrets written
# by create-tenant.sh, its memory-db container): the update keeps them and copies nothing.
old_note() { # <author> <scope> <text>
  curl -s -o /dev/null -w '%{http_code}' -X POST -H "x-forwarded-email: $1" -H 'content-type: application/json' \
    -d "$(jq -cn --arg scope "$2" --arg text "$3" '{scope: $scope, kind: "fact", text: $text}')" http://127.0.0.1:18080/mndt-api/memory
}
NOTE_TEAM="Repetition: note d'equipe de l'ancienne version"
NOTE_OWNER_USER="Repetition: note personnelle de l'owner"
NOTE_OWNER_MISSION="Repetition: note de mission de l'owner"
NOTE_ADMIN_USER="Repetition: note personnelle de l'admin"
NOTE_ADMIN_MISSION="Repetition: note de mission de l'admin"
planted="$(old_note "$owner" team "$NOTE_TEAM") $(old_note "$owner" user "$NOTE_OWNER_USER") $(old_note "$owner" mission "$NOTE_OWNER_MISSION")"
planted="$planted $(old_note "$admin" user "$NOTE_ADMIN_USER") $(old_note "$admin" mission "$NOTE_ADMIN_MISSION")"
# The base's secrets: none before a ninth is updated; a tenth has its four.
secrets_before=$(find "$root/etc/mndt/datanalysis" -maxdepth 1 -name 'memory_*' 2>/dev/null | wc -l)
# Their files as the old version left them (mode, owner, inode, time, size): never their values.
secrets_print() { for secret in memory_super memory_owner memory_app memory_backup; do stat -c "$secret=%a:%u:%i:%Y:%s" "$root/etc/mndt/datanalysis/$secret" 2>/dev/null || echo "$secret=absent"; done | tr '\n' ' '; }
secrets_files_before=$(secrets_print)
# The old version's notes as its members read them (GET /memory), the owner's and the admin's:
# one line per note, « id<TAB>text », a note both read listed once (by its id, never by its
# text: two notes of the same text stay two lines).
repetition_notes() { for who in "$owner" "$admin"; do curl -s -H "x-forwarded-email: $who" http://127.0.0.1:18080/mndt-api/memory | jq -r '.notes[]? | select(.text | startswith("Repetition: ")) | "\(.id)\t\(.text)"' 2>/dev/null; done | sort -u; }
lines_of() { printf '%s' "$1" | grep -c . || true; }
twice_of() { printf '%s\n' "$1" | cut -f2 | grep . | sort | uniq -d | grep -c . || true; } # texts held by more than one note
# The departure, from the old version itself: its tree ships the memory base's migrations
# from the tenth (#189), none up to the ninth. Never from a container left on this machine.
if git -C "$repo" cat-file -e "$old_ref:packages/host/mndt/deploy/memory/migrations" 2>/dev/null; then
  departure=tenth
  notes_before=$(repetition_notes)
  old_notes=$(lines_of "$notes_before")
  twice_before=$(twice_of "$notes_before")
  where_notes="the memory base holds $old_notes of them (GET /memory)"
else
  departure=ninth
  old_notes=$(docker exec $project-workbench node -e 'const s = JSON.parse(require("fs").readFileSync("/state/state.json", "utf8")); console.log((s.memories ?? []).length)' 2>/dev/null || echo '?')
  where_notes="state.json holds $old_notes note(s)"
fi
echo "departure: the $departure jump's memory; the old version wrote: $planted; $where_notes; the base's secrets before the update: $secrets_before"
[ "$planted" = "201 201 201 201 201" ] && [ "$old_notes" != '?' ] && [ "$old_notes" -ge 5 ] || die old-notes "the old version did not keep the notes ($planted; $where_notes)"

# The guide's backups (§13.11 c.), before anything of the new version is written:
# the rollback rehearsal (reverse-rollback-10.sh) puts them back, as the guide does.
# The data (state, grants, the cards' descriptor, automations, roles) in a folder of
# their own, never beside the compose: the rollback copies the compose's folder back whole.
# The backups hold the memory's secrets from the tenth: readable by their owner only.
mkdir -m 700 "$root/backup" && mkdir -m 700 "$root/backup/data"
# From the tenth, the memory's four secrets are 400 to the base's uid (999). On the server root
# makes the copy; here too, as root (--user 0:0, said, never the image's default): uid 999 could
# read them but neither write into this user's backup folder nor keep the other files' owner,
# and cp -a must keep both owners and modes for the rollback. The image: the base's, as the old
# create-tenant.sh names it. A ninth has none: a plain copy.
backup_etc() {
  if [ "$departure" = tenth ]; then
    docker run --rm --user 0:0 -v "$root/etc/mndt/datanalysis:/c:ro" -v "$root/backup:/b" --entrypoint cp \
      "$(sed -n 's/^memory_image=//p' "$old/create-tenant.sh")" -a /c /b/etc
  else cp -a "$root/etc/mndt/datanalysis" "$root/backup/etc"; fi
}
cp -a "$app" "$root/backup/compose" && backup_etc \
  && cp -a "$data/state.json" "$data/grants.json" "$data/connectors/approvals.json" "$root/backup/data/" \
  || die backup "the guide's backups could not be made"
for f in automations.json roles.json; do if [ -e "$data/$f" ]; then cp -a "$data/$f" "$root/backup/data/"; fi; done
step "A4. what the eleventh holds, measured; a member starts polling the page"
measure_before
# When the update starts: a copy the new version made would be dated after it.
update_started=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
step "B1. step 13: create-tenant.sh with the same arguments, the LLM routes"
own
roles_before=absent; [ -f "$data/roles.json" ] && roles_before=$(sha256sum < "$data/roles.json")
briefings_done() { docker exec $project-workbench node -e 'const s = JSON.parse(require("fs").readFileSync("/state/state.json", "utf8")); const t = (s.schedules ?? []).find(x => x.kind === "briefing"); console.log(t === undefined ? 0 : (s.messages ?? []).filter(m => m.mission?.scheduleId === t.id && m.mission.status === "done").length)' 2>/dev/null || echo '?'; }
briefings_before=$(briefings_done)
tenant "$deploy" || die tenant "create-tenant.sh of this version failed"
MNDT_HOME=$data python3 "$deploy/llm/render-llm-routes.py" --env-file "$data/model.env" || die routes "the LLM routes of this version were not written"
fake_scaleway
# As rehearse.sh: a mission runs on the default model, here the fake one, and a
# second MCP server is mounted that no channel allows (the drive's tool probe).
for routes in $(grep -rl "id: agent-default-model" "$data" 2>/dev/null); do
  sed -i "s#config: {provider: scaleway-genapi, model: deepseek-v4.1-flash}#config: {provider: vllm-qwen, model: fake-qwen}#" "$routes"
done
echo "installed renderer now: $(grep -c patchfile "$app/gateway/render-connectors.py") mention(s) of patchfile"

step "B2. docker compose up -d on $new_image: a container whose configuration did not change is kept"
machines_images_present || die machines-images "the computers' images are missing: build them first (build-machines.sh)"
compose_for "$new_image"
signed_override
# Readable by the containers, but never under home/: the workbench refuses a
# credentials file readable beyond its owner (credentials-local, mode 600). Nor the
# guide's backups (700, the memory's secrets from the tenth): no container reads them.
find "$root" \( -path "$data/home" -o -path "$root/backup" \) -prune -o -exec chmod a+rX {} + 2>/dev/null
node "$here/up-run.mjs" "$root/compose.yml" "$root/compose.override.yml" $project || die up "up-run.mjs could not start the containers"
# As the guide does: seed-team.sh right after up -d, without waiting here.
gateway_code=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' $project-gateway | grep -c '^MNDT_GATEWAY_CODE=' || true)
echo "gateway: $(docker inspect -f '{{.State.StartedAt}}' $project-gateway), code fingerprint in its env: $gateway_code"

step "B3. seed-team.sh right away (it restarts the workbench itself when approvals changed), then the installed renderer"
started_before=$(docker inspect -f '{{.State.StartedAt}}' $project-workbench)
# What seed-team.sh restarts on: the approvals descriptor and the patch it renders.
approvals_print() { for f in "$data/connectors/approvals.json" "$web_patch"; do if [ -f "$f" ]; then sha256sum < "$f"; else echo absent; fi; done; }
approvals_before=$(approvals_print)
own
seed "$deploy"; seeded=$?; echo "seed-team.sh exit $seeded"
started_after=$(docker inspect -f '{{.State.StartedAt}}' $project-workbench)
approvals_after=$(approvals_print)
# When seed-team.sh changed the approvals descriptor or its rendered patch, it
# must have restarted the workbench on its own (no restart of ours hides it).
# When neither changed (an instance whose catalog is already this one's), no
# restart is the right answer: the check does not assume the update changes it.
restarted=0
seed_restart_verdict "$approvals_before" "$approvals_after" "$started_before" "$started_after" || restarted=1
own
# The second MCP server no channel allows (the drive's tool probe), mounted now
# that seed-team.sh has rewritten the descriptors from this version's catalog:
# the instance renders nothing before it either. facts-mcp.mjs itself: this
# version's create-tenant.sh installed it (tools-current).
printf 'Faits de repetition.\n' > "$data/tools/facts.md"
MNDT_HOME=$data RENDER_SCRIPT="$app/gateway/render-connectors.py" CONNECTOR_CATALOG="$app/gateway/catalog.json" \
  bash "$deploy/enable-facts-connector.sh" /nonexistent.tar.gz --no-restart || echo "KO facts-mounted  the facts server was not mounted"
patch_before=$(sha256sum < "$web_patch" 2>/dev/null)
MNDT_HOME=$data python3 "$app/gateway/render-connectors.py"; rendered=$?; echo "installed renderer exit $rendered"
# As install-connectors.sh: a restart only when the renderer changed the patch.
if [ "$(sha256sum < "$web_patch" 2>/dev/null)" != "$patch_before" ]; then echo "the renderer changed the patch: restart"; keep_log; docker restart $project-workbench >/dev/null; else echo "the renderer changed nothing"; fi
if health 80; then echo "the workbench answers"; else echo "KO workbench-answers  the workbench does not answer"; echo "workbench: $(state)"; docker exec $project-workbench tail -15 /run/mndt-launch/web.log 2>/dev/null | grep -v 'token='; docker logs $project-workbench 2>&1 | grep -v 'token=' > "$root/workbench-container.log"; echo "--- the container's log, kept in $root/workbench-container.log:"; tail -15 "$root/workbench-container.log"; fi

# The proof that the plugin loaded (the tenth jump's lesson): dsh's log of this
# start says « host-mndt: loaded, memory schema N », N the tree's last migration,
# and no failed import. A failed import otherwise showed only as a 502.
schema_shipped=$(ls "$deploy/memory/migrations" | grep -E '^[0-9]{3}-' | sort | tail -1 | cut -c1-3 | sed 's/^0*//')
loaded_log=$(mktemp)
loaded_start=$(docker inspect -f '{{.State.StartedAt}}' $project-workbench 2>/dev/null)
for _ in $(seq 1 30); do
  # The log drive.mjs reads too: the team tenant's, emptied at each start (the previous kept as .1).
  docker exec $project-workbench sh -c 'cat "${DSH_MNDT_WEB_LOG:-/run/mndt-launch/web.log}" 2>/dev/null' > "$loaded_log"
  grep -aq 'host-mndt: loaded\|host-mndt: failed\|failed to import' "$loaded_log" && break; sleep 2
done
plugin_loaded_verdict "$loaded_log" "${schema_shipped:-0}" "$loaded_start"; rm -f "$loaded_log"
# No session sent to the engine's publisher, after the update too (rehearse.sh engine-telemetry-off).
telemetry=$(docker exec -i -w /app/apps/cli $project-workbench node --input-type=module - < "$here/telemetry-off.mjs" 2>&1 | tail -1)
case "$telemetry" in
  "session-telemetry-otel=disabled desktop-product-telemetry="*-only" product-analytics="*-only|"session-telemetry-otel=disabled desktop-product-telemetry=absent product-analytics=absent")
    echo "OK  engine-telemetry-off  the composed web profile: $telemetry" ;;
  *) echo "KO  engine-telemetry-off  the composed web profile: ${telemetry:-no answer}" ;;
esac
# The personal connections, new with the twelfth: an instance updated without the vault's
# reader (/etc/mndt/<slug>/vault-reader.env, put by hand) keeps them off, as before it: no
# line of the vault in its compose, the workbench says so once, every row unusable.
vault_lines=$(grep -c 'vault-reader\|MNDT_VAULT_READER_FILE\|MNDT_PERSONAL_CONNECTIONS' "$app/docker-compose.yml") || vault_lines=0
vault_said=0
for _ in $(seq 1 30); do
  vault_said=$( { docker exec $project-workbench sh -c 'cat "$DSH_MNDT_WEB_LOG.1" "$DSH_MNDT_WEB_LOG" 2>/dev/null'; docker logs $project-workbench 2>&1; } | grep -ac 'no vault reader (MNDT_VAULT_READER_FILE): the personal connections are off') || vault_said=0
  [ "$vault_said" -ge 1 ] && break; sleep 2
done
vault_rows=$(curl -s -m 20 -H "x-forwarded-email: $owner" http://127.0.0.1:18080/mndt-api/me/connections | jq -r '[.connections[]?.usable] | unique | join(",")' 2>/dev/null)
if [ "$vault_lines" = 0 ] && [ "$vault_said" -ge 1 ] && [ "$vault_rows" = false ]; then
  echo "OK  vault-off-kept  updated without a reader's file: nothing of the vault in the compose, « the personal connections are off » said, every row usable: false"
else
  echo "KO  vault-off-kept  compose lines $vault_lines, said $vault_said, rows usable « $vault_rows »"
fi

# The space's models by role, on an instance that had none: create-tenant.sh wrote
# the default policy (or kept the operator's, byte for byte), the workbench is
# told where it is and reads it, and it declares what a mission may cost. Without
# it, the first morning's briefing would be refused.
roles_read=$(docker exec $project-workbench node -e 'const p = JSON.parse(require("fs").readFileSync(process.env.DSH_MNDT_MODEL_ROLES_FILE, "utf8")); console.log(p.missionEurMax > 0 ? "missionEurMax=" + p.missionEurMax : "no missionEurMax")' 2>&1 | tail -1)
roles_kept=1; [ "$roles_before" = absent ] || [ "$roles_before" = "$(sha256sum < "$data/roles.json")" ] || roles_kept=0
case "$roles_read" in
  missionEurMax=*) roles_ok=$roles_kept ;;
  *) roles_ok=0 ;;
esac
if [ "$roles_ok" = 1 ]; then echo "OK  roles-installed  before the update: ${roles_before%% *}; the workbench reads its policy: $roles_read"
else echo "KO  roles-installed  before the update: ${roles_before%% *}, kept $roles_kept; the workbench reads « $roles_read »"; fi

# The objects as the update left them, before the checks below write their own (B7 compares).
measure_snapshot

step "B3 bis. the memory: its secrets, memory-migrate, the old notes copied once and where they belong, a dump that carries them"
# The base's four secrets: written by this version's create-tenant.sh, 400, the base's uid (999). Their values are never read here.
modes=""; secrets_ok=1
for secret in memory_super memory_owner memory_app memory_backup; do
  mode=$(stat -c '%a:%u' "$root/etc/mndt/datanalysis/$secret" 2>/dev/null || echo absent)
  modes="$modes $secret=$mode"; [ "$mode" = 400:999 ] || secrets_ok=0
done
if [ "$departure" = ninth ]; then
  if [ "$secrets_ok" = 1 ] && [ "$secrets_before" = 0 ]; then echo "OK  memory-secrets  none before the update, after create-tenant.sh:$modes"
  else echo "KO  memory-secrets  before the update $secrets_before, after:$modes (each 400:999 expected)"; fi
else
  # From the tenth: the same four files, never rewritten (a new password would lock the base out).
  secrets_files_after=$(secrets_print)
  # Their backup too: in a folder of 700, each 400 to the base's uid, as the old version left them.
  backup_kept="$(stat -c '%a' "$root/backup" 2>/dev/null)$(for secret in memory_super memory_owner memory_app memory_backup; do stat -c " %a:%u" "$root/backup/etc/$secret" 2>/dev/null || echo " absent"; done | tr -d '\n')"
  if [ "$secrets_ok" = 1 ] && [ "$secrets_before" = 4 ] && [ "$secrets_files_after" = "$secrets_files_before" ] \
     && [ "$backup_kept" = "700 400:999 400:999 400:999 400:999" ]; then echo "OK  memory-secrets  the old version's four, kept as they were by create-tenant.sh:$modes; their backup: $backup_kept"
  else echo "KO  memory-secrets  before the update $secrets_before « $secrets_files_before », after « $secrets_files_after » (the same four files, 400:999, expected); their backup « $backup_kept » (700 and 400:999 expected)"; fi
fi
migrate_code=$(docker inspect -f '{{.State.ExitCode}}' $project-memory-migrate 2>/dev/null || echo absent)
migrate_said=$(docker logs $project-memory-migrate 2>&1 | grep -o 'the schema is at version [0-9]*' | tail -1)
if [ "$migrate_code" = 0 ] && [ -n "$migrate_said" ]; then echo "OK  memory-migrated  memory-migrate exited 0 ($migrate_said)"
else echo "KO  memory-migrated  memory-migrate exit $migrate_code « ${migrate_said:-no schema line} »"; fi
# The operator's lines go to the web log, which each start keeps once as .1 (the
# entrypoint keeps no .2). Two restarts can come between the update's start and here
# (seed-team.sh, then the renderer's): the log the harness kept before its own restart
# (keep_log) is read too.
operator_log() { cat "$root/operator-kept.log" 2>/dev/null; docker exec $project-workbench sh -c 'cat "$DSH_MNDT_WEB_LOG.1" "$DSH_MNDT_WEB_LOG" 2>/dev/null'; }
this_start_log() { docker exec $project-workbench sh -c 'cat "$DSH_MNDT_WEB_LOG" 2>/dev/null'; }
if [ "$departure" = ninth ]; then
  copied=""
  for _ in $(seq 1 60); do
    copied=$(operator_log | grep -o 'the base is ready; [0-9]* note(s) of state.json copied, once[^"]*' | tail -1)
    [ -n "$copied" ] && break; sleep 2
  done
  copied_n=$(echo "$copied" | grep -o '[0-9]* note(s)' | grep -o '[0-9]*')
  if [ -n "$copied" ] && [ "$copied_n" = "$old_notes" ]; then echo "OK  memory-notes-copied  « $copied »: the $old_notes note(s) of the old state.json"
  else echo "KO  memory-notes-copied  « ${copied:-no copy line} », the old state.json held $old_notes"; fi
else
  # From the tenth: the new version copies nothing. Read on this start only (this_start_log):
  # the launch volume keeps the old version's log (.1), and a tenth wrote « copied, once » at
  # its own first start. The base dates its copy: before the update started, so the old
  # version's. And the notes are the very same: same ids, no text held twice that was not.
  ready=""
  for _ in $(seq 1 60); do
    ready=$(this_start_log | grep -o "the base is ready (state.json's [0-9]* note(s) copied on [^)]*)" | tail -1)
    [ -n "$ready" ] && break; sleep 2
  done
  copied_on=$(echo "$ready" | sed -n 's/.* copied on \(.*\))$/\1/p')
  copied_here=$(this_start_log | grep -c 'copied, once') || copied_here=0
  notes_after=$(repetition_notes)
  kept_notes=$(lines_of "$notes_after"); twice_after=$(twice_of "$notes_after")
  if [ -n "$copied_on" ] && [[ "$copied_on" < "$update_started" ]] && [ "$copied_here" = 0 ] \
     && [ "$notes_after" = "$notes_before" ] && [ "$twice_after" = "$twice_before" ]; then
    echo "OK  memory-notes-kept  « $ready », before the update ($update_started): nothing copied again; the same $kept_notes note(s) by id, $twice_after text(s) held twice as before"
  else echo "KO  memory-notes-kept  « ${ready:-no ready line} » (update at $update_started), $copied_here copy line(s) on this start; $kept_notes note(s) read, $old_notes before; texts held twice $twice_after, $twice_before before"; fi
fi
# Where each note lands, read by each member: team → company (everyone); user and mission → person, their author's
# (a mission is private to whoever asked it); never a lane's note in company.
memory_of() { curl -s -H "x-forwarded-email: $1" http://127.0.0.1:18080/mndt-api/memory; }
memory_of "$owner" > "$root/memory-owner.json"; memory_of "$admin" > "$root/memory-admin.json"; memory_of "$viewer" > "$root/memory-viewer.json"
placed() { # <file> <text> : the note's scope as that reader reads it, or « unread »
  jq -r --arg t "$2" '[.notes[]? | select(.text == $t) | "\(.scope.kind):\(.scope.id)"] | if length == 0 then "unread" else join(",") end' "$1"
}
lane_in_company=$(jq -s --arg team "$NOTE_TEAM" '[.[].notes[]? | select(.scope.kind == "company" and (.text | startswith("Repetition: ")) and .text != $team)] | length' \
  "$root/memory-owner.json" "$root/memory-admin.json" "$root/memory-viewer.json")
seen="team: owner $(placed "$root/memory-owner.json" "$NOTE_TEAM"), viewer $(placed "$root/memory-viewer.json" "$NOTE_TEAM");"
seen="$seen owner's mission: $(placed "$root/memory-owner.json" "$NOTE_OWNER_MISSION"), to the admin $(placed "$root/memory-admin.json" "$NOTE_OWNER_MISSION");"
seen="$seen admin's mission: $(placed "$root/memory-admin.json" "$NOTE_ADMIN_MISSION"), to the owner $(placed "$root/memory-owner.json" "$NOTE_ADMIN_MISSION");"
seen="$seen owner's user: $(placed "$root/memory-owner.json" "$NOTE_OWNER_USER"), to the viewer $(placed "$root/memory-viewer.json" "$NOTE_OWNER_USER"); lane notes in company: $lane_in_company"
company_id=$(jq -r --arg t "$NOTE_TEAM" '[.notes[]? | select(.text == $t) | .scope.id][0] // ""' "$root/memory-owner.json")
if [ "$(placed "$root/memory-owner.json" "$NOTE_TEAM")" = "company:$company_id" ] && [ -n "$company_id" ] \
   && [ "$(placed "$root/memory-viewer.json" "$NOTE_TEAM")" = "company:$company_id" ] \
   && [ "$(placed "$root/memory-owner.json" "$NOTE_OWNER_MISSION")" = "person:$owner" ] && [ "$(placed "$root/memory-admin.json" "$NOTE_OWNER_MISSION")" = unread ] \
   && [ "$(placed "$root/memory-admin.json" "$NOTE_ADMIN_MISSION")" = "person:$admin" ] && [ "$(placed "$root/memory-owner.json" "$NOTE_ADMIN_MISSION")" = unread ] \
   && [ "$(placed "$root/memory-owner.json" "$NOTE_OWNER_USER")" = "person:$owner" ] && [ "$(placed "$root/memory-viewer.json" "$NOTE_OWNER_USER")" = unread ] \
   && [ "$(placed "$root/memory-admin.json" "$NOTE_ADMIN_USER")" = "person:$admin" ] && [ "$lane_in_company" = 0 ]; then
  echo "OK  memory-notes-scopes  $seen"
else echo "KO  memory-notes-scopes  $seen"; fi
# Once: a restart copies nothing again (an erasure is never undone), it says when the copy was made.
owner_count=$(jq '.notes | length' "$root/memory-owner.json")
docker restart $project-workbench >/dev/null
health 80 || echo "the workbench does not answer after its restart: $(state)"
again=""
for _ in $(seq 1 60); do
  again=$(this_start_log | grep -o "the base is ready (state.json's [0-9]* note(s) copied on [^)]*)" | tail -1)
  [ -n "$again" ] && break; sleep 2
done
owner_again=$(memory_of "$owner" | jq '.notes | length')
recopied=$(this_start_log | grep -c 'copied, once') || recopied=0
if [ -n "$again" ] && [ "$recopied" = 0 ] && [ "$owner_again" = "$owner_count" ]; then echo "OK  memory-notes-once  after a restart: « $again »; the owner reads $owner_again note(s), as before"
else echo "KO  memory-notes-once  after a restart: « ${again:-no line} », $recopied copy line(s); the owner reads ${owner_again:-?} note(s), $owner_count before"; fi
# A dump made now (backup.sh --once, the rollback's) carries the copied notes, and a restore lists them.
# The dump is the one --once says it wrote, never the newest on the disk: a --once that
# failed would otherwise be read on the dump made at start (C on #201).
dumped=$(docker exec $project-memory-backup sh /opt/memory/backup.sh --once 2>&1 | tr '\n' ';')
last=$(echo "$dumped" | grep -o 'mndt-[0-9TZ:-]*\.dump written' | tail -1 | sed 's/ written$//')
[ -n "$last" ] && last=/backups/$last
in_dump=$( [ -n "$last" ] && docker exec $project-memory-backup sh -c "pg_restore --data-only --table=note -f - '$last' | grep -c 'Repetition: ' || true" 2>/dev/null)
in_dump=${in_dump:-0}
if [ -n "$last" ] && [ "${in_dump:-0}" -ge 5 ]; then echo "OK  memory-dump-notes  ${last##*/}: $in_dump note(s) of the old version in the dump"
else echo "KO  memory-dump-notes  « ${last:-no dump} », $in_dump note(s) of the old version; --once « $dumped »"; fi

step "B4. both patch files, then the connectors without any model"
checked=0
for file in "$data/home/cordis.patch.yml" "$web_patch"; do
  python3 "$deploy/patchfile.py" "$file" --check || checked=1
done
echo "workbench: $(state)"
# The connector code create-tenant.sh installed: in the workbench, each file the
# same as this version's, and the two the update used to miss carry its marks
# (mcp-check.mjs knows --discover, facts-mcp.mjs answers « method not found »).
# Nothing here copies them: the tenant's own scripts must.
tools_current() {
  local stale="" tool inside
  for tool in approvals-mcp.mjs mcp-proxy.mjs office365-mcp.mjs facts-mcp.mjs mcp-check.mjs; do
    inside=$(docker exec $project-workbench sha256sum /opt/mndt-tools/$tool 2>/dev/null | cut -c1-16)
    [ "$inside" = "$(sha256sum "$deploy/connectors/$tool" | cut -c1-16)" ] || stale="$stale $tool"
  done
  local marks; marks=$(docker exec $project-workbench sh -c "grep -c 'sonde server/discover' /opt/mndt-tools/mcp-check.mjs; grep -c 'method not found' /opt/mndt-tools/facts-mcp.mjs" 2>/dev/null | paste -sd' ')
  if [ -z "$stale" ] && [ "${marks%% *}" -ge 1 ] 2>/dev/null && [ "${marks##* }" -ge 1 ] 2>/dev/null; then
    echo "OK  tools-current  the 5 connector files in /opt/mndt-tools are this version's (sha256), marks found (mcp-check --discover, facts -32601: $marks)"
  else
    echo "KO  tools-current  stale or missing in /opt/mndt-tools:${stale:- none}; marks « ${marks:-none} »"
  fi
}
tools_current
# mcp-check.mjs: this version's create-tenant.sh installed it, as on the
# instance (an update does not run install-connectors.sh).
MNDT_ROOT=$root MNDT_CHECK_EXEC="docker exec -i $project-workbench" bash "$deploy/tenant/check-connectors.sh" datanalysis; connectors=$?
echo "check-connectors.sh exit $connectors"

step "B4 bis. the attack of the security report, from the workbench"
attack; attacked=$?
echo "attack exit $attacked (0 = every path refused)"
deposit_check http://127.0.0.1:18080 "$owner" "$root"; deposited=$?

step "B5. the page, the turn, the resets"
# The launch token and the shell's log left under /state by the old version are gone.
gone=0
if [ -e "$data/web-token" ]; then echo "KO  web-token-gone  $data/web-token is still there"; gone=1; else echo "OK  web-token-gone  no launch token under /state"; fi
if [ -e "$data/home/web.log" ]; then echo "KO  web-log-gone    $data/home/web.log is still there"; gone=1; else echo "OK  web-log-gone    no shell log under /state"; fi
page=0
if page_ready 150; then echo "the page is ready (launch token published)"; else page=1; echo "KO page-session  the gateway opens no session after 450 s (no launch token)"; docker logs --tail 5 $project-workbench 2>&1; fi
playwright=$(ls -d "$repo"/node_modules/.pnpm/playwright@*/node_modules/playwright 2>/dev/null | sort -V | head -1)
if [ -z "$playwright" ]; then echo "KO playwright  Playwright is not installed in $repo/node_modules (pnpm install)"; exit 1; fi
MNDT_REHEARSAL_CATALOG="$app/gateway/catalog.json" node "$here/drive.mjs" "$playwright/index.mjs" $project "$root/shots"; driven=$?
# A drive that dies prints no KO for the checks it never reached: say it, or
# the TOTAL reads ko=0 over a run cut short.
[ "$driven" = 0 ] || echo "KO  drive-exit  drive.mjs exited $driven: the checks after its last line were not run"
step "B7. what a member saw, the data kept, the eleventh's scope card"
measure_after; measured=$?
# The drive ran a briefing on the updated instance: done, under the new policy.
briefings_after=$(briefings_done)
if [ "$briefings_before" != '?' ] && [ "$briefings_after" != '?' ] && [ "$briefings_after" -gt "$briefings_before" ]; then
  echo "OK  briefing-after-update  briefings done: $briefings_before before the update, $briefings_after after the drive"
else
  echo "KO  briefing-after-update  briefings done: $briefings_before before the update, $briefings_after after the drive"
fi

step "B6. the members' computers, new with this version (runtime $REHEARSAL_RUNTIME)"
bash "$here/machines-checks.sh" $project $owner operateur@datanalysis.re "$machines_space"; machined=$?
connector_secrets_check "$data" $project-workbench || machined=1

step "B8. the way back: the eleventh's image on the twelfth's data"
measure_rollback

# Every step whose exit decides the verdict, said as one check: a step that failed without
# printing a KO (the 13a deposit, 23/12) no longer turns the run red in silence.
steps_failed=""
for step_var in measured page machined attacked deposited seeded rendered checked connectors driven gone restarted; do [ "${!step_var:-1}" = 0 ] || steps_failed="$steps_failed $step_var"; done
[ "${broke:-0}" = 1 ] || steps_failed="$steps_failed broke"
steps_exit_verdict "$steps_failed" 13
[ "${measured:-1}" = 0 ] && [ "$page" = 0 ] && [ "$machined" = 0 ] && [ "$attacked" = 0 ] && [ "$deposited" = 0 ] && [ "$broke" = 1 ] && [ "$seeded" = 0 ] && [ "$rendered" = 0 ] && [ "$checked" = 0 ] && [ "$connectors" = 0 ] && [ "$driven" = 0 ] && [ "$gone" = 0 ] && [ "$restarted" = 0 ]
verdict=$?
