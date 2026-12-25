#!/usr/bin/env bash
# The assembled lot 1 rehearsal, in the instance's real order, on this machine:
#   1. create-tenant.sh, the LLM keys and routes, the role file;
#   2. the workbench's first start (DSH writes its default patch template);
#   3. the real seed-team.sh (approvals mounted, workbench restarted, agents
#      seeded), its two Compose calls passed through compose-shim.sh;
#   4. the restart survives, then drive.mjs: the real page in Chromium, the
#      shell's WebSocket, a real agent turn on a fake LLM, abrupt resets.
# Nothing leaves this machine: the LLM routes point at fake-llm.mjs, SSO is
# replaced by the identity header given to the gateway.
#
#   rehearse.sh <workbench image> [rehearsal root]
# The image is built beforehand from a clean export of the branch, as on the
# server: docker build -f packages/host/mndt/deploy/Dockerfile.workbench -t <image> .
# KEEP=1 leaves the containers running for inspection.
# NEW_REF names the tenant scripts to deploy (create-tenant.sh, seed-team.sh,
# the tools, the routes renderer), extracted from that commit; the harness
# (deploy/rehearsal) stays the running tree's. Without it, the running tree's
# scripts are deployed: an image of another version would be mixed with them.
set -uo pipefail
# A step that cannot go on says why, as a named KO, then stops.
die() { echo "KO $1  $2"; exit 1; }
image=${1:?usage: rehearse.sh <workbench image> [rehearsal root]}
here=$(cd "$(dirname "$0")" && pwd)
# The checks a full run makes, by name, each printed once OK or KO (the exit
# trap compares): change the list with the checks.
EXPECTED_CHECKS=$here/expected-checks-rehearse.txt
deploy=$(cd "$here/.." && pwd)
. "$here/checks.sh"
repo=$(cd "$deploy/../../../.." && pwd)
project=mndt-rehearsal
# The members' computers: their images, their settings, their cleanup.
. "$here/machines-rehearsal.sh"
# The vault of the personal connections: a stand-in for Secret Manager, its checks (step 10).
. "$here/vault-rehearsal.sh"
# The rehearsal root is written freely (model.env, grants.json, chmod -R): never
# an existing instance. Only a new or empty folder under the temporary directory.
tmp_base=$(cd "${TMPDIR:-/tmp}" && pwd -P)
if [ -n "${2:-}" ]; then
  # Resolved without creating anything: a refused root is never touched.
  root=$(realpath -m "${2}")
else
  root=$(mktemp -d "$tmp_base/mndt-rehearsal-XXXX")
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
# The live probe's witnesses, planted in the running workbench (step 6): taken
# away right after the probe, and here again whatever stopped the run. A flat
# transcript left under /state/home/sessions makes every later turn of a kept
# stack fail (« unsupported flat-file layout »), and the engine keeps its
# session index in memory: a kept stack also restarts its workbench.
unplant_live() {
  [ "${planted_live:-0}" = 1 ] || return 0
  docker exec -u 0 $project-workbench sh -c 'rm -rf /state/channels/chn_other /state/channels/chn_probe "/state/home/sessions/--state-channels-chn_other-files--" /state/traces/chn_probe \
    /tmp/probe-tools /tmp/dsh-subprocess-other /dev/shm/canary /etc/mndt-probe-searched.conf' >/dev/null 2>&1
  planted_live=0
  unplanted_live=1
}

cleanup() {
  unplant_live
  # The reader's copies of the vault measure (vault-rehearsal.sh), whatever stopped the run.
  rm -f "$root/vault-reader.keep" "$root/vault-reader.next" 2>/dev/null
  if [ "${KEEP:-0}" = 1 ] && [ "${unplanted_live:-0}" = 1 ]; then
    docker restart $project-workbench >/dev/null 2>&1 && echo "kept stack: the probe's witnesses removed, the workbench restarted (its session index is in memory)"
  fi
  if [ "${KEEP:-0}" != 1 ]; then
    docker rm -f $project-gateway $project-workbench $project-fakellm $project-signer $project-fakesm >/dev/null 2>&1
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
  grep -v '^#' "$EXPECTED_CHECKS" | sort -u > "$root/checks-expected.txt"
  expected=$(grep -c . "$root/checks-expected.txt") || expected=0
  missing=$(sort -u "$root/checks-seen.txt" | comm -23 "$root/checks-expected.txt" - | tr '\n' ' ')
  unexpected=$(sort -u "$root/checks-seen.txt" | comm -13 "$root/checks-expected.txt" - | tr '\n' ' ')
  if [ -n "$missing" ]; then echo "KO missing-checks ${missing% }"; total_ko=$((total_ko + 1)); fi
  for name in $(sort "$root/checks-seen.txt" | uniq -d); do echo "KO duplicate-check $name"; total_ko=$((total_ko + 1)); done
  if [ -n "$unexpected" ]; then echo "KO unexpected-check ${unexpected% }  printed, not declared in $(basename "$EXPECTED_CHECKS")"; total_ko=$((total_ko + 1)); fi
  echo "TOTAL ok=$total_ok ko=$total_ko expected=$expected"
  echo "rehearsal root: $root"
  if [ "$total_ko" -gt 0 ] || [ "${verdict:-1}" != 0 ]; then exit 1; fi
}
trap cleanup EXIT
# Everything said goes to the screen and to output.log, which the total counts.
: > "$root/output.log"
exec 3>&1 4>&2
exec > >(tee -a "$root/output.log") 2>&1
tee_pid=$!
if [ -n "${NEW_REF:-}" ]; then
  mkdir -p "$root/new"
  git -C "$repo" archive "$NEW_REF" packages/host/mndt/deploy | tar -x -C "$root/new" || die new-archive "cannot extract the tenant scripts of $NEW_REF"
  deploy=$root/new/packages/host/mndt/deploy
  echo "tenant scripts: $NEW_REF (the harness stays this tree's)"
fi
owner=duke@datanalysis.re; viewer=smarion@datanalysis.re; admin=jadmin@datanalysis.re
app=$root/opt/mndt/datanalysis; data=$root/data/mndt/datanalysis/live
mkdir -p "$root/root" "$root/shots"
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
  vault_tls_make || die vault-tls "the vault stand-in's certificate could not be made (openssl)"
  cat > "$root/compose.override.yml" <<YML
networks:
  outside: {}
services:
  workbench:
    # Nothing leaves this machine: the managed endpoint answers nowhere.
    extra_hosts: ["api.scaleway.ai:127.0.0.1"]
    # The vault's stand-in (vault-rehearsal.sh), named for a rehearsal only: never in a tenant's compose.
    environment:
      MNDT_REHEARSAL: "1"
      MNDT_VAULT_REHEARSAL_API: https://fakesm:8443
      NODE_EXTRA_CA_CERTS: /opt/vault-tls/cert.pem
    volumes: ["$vault_tls/cert.pem:/opt/vault-tls/cert.pem:ro"]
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
$(vault_override_service)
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
step() { last_step=$*; printf '\n== %s\n' "$*"; }
health() {
  for _ in $(seq 1 "${1:-80}"); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/mndt-api/health)" = 200 ] && return 0
    sleep 3
  done
  return 1
}
# When the workbench does not answer: the shell's log, and the container's own (its entrypoint's
# words before any shell log), kept in the rehearsal's root; lines naming a token are left out.
workbench_log() {
  echo "--- last lines of the shell log (/run/mndt-launch/web.log)"; docker exec $project-workbench tail -15 /run/mndt-launch/web.log 2>/dev/null | grep -v 'token='
  docker logs $project-workbench 2>&1 | grep -v 'token=' > "$root/workbench-container.log"
  echo "--- last lines of the container's log (kept whole in $root/workbench-container.log), state $(docker inspect -f '{{.State.Status}} restarts {{.RestartCount}}' $project-workbench 2>/dev/null)"
  tail -15 "$root/workbench-container.log"
}

# The tenant's own script, as on the instance, into the rehearsal's root (again at step 10).
tenant_render() {
  MNDT_ROOT=$root bash "$deploy/create-tenant.sh" datanalysis equipe.datanalysis.re --owner $owner \
    --client-id 00000000-0000-0000-0000-000000000000 --client-secret-file /root/entra_client_secret --no-docker
}
# The rendered compose, at the rehearsal's paths and images (again at step 10).
rehearsal_compose() {
  sed -e "s#/data/mndt/datanalysis/members#$root/data/mndt/datanalysis/members#g" -e "s#/etc/mndt-members/datanalysis#$root/etc/mndt-members/datanalysis#g" -e "s#/data/mndt/datanalysis/memory-db#$root/data/mndt/datanalysis/memory-db#g" -e "s#/data/mndt/datanalysis/memory-backups#$root/data/mndt/datanalysis/memory-backups#g" -e "s#/data/mndt/datanalysis/live#$data#g" -e "s#/opt/mndt/datanalysis#$app#g" -e "s#/etc/mndt/datanalysis#$root/etc/mndt/datanalysis#g" \
      -e "s#image: mndt-machines:local#image: $machines_image#" -e "s#PC_IMAGE: mndt-pc:local#PC_IMAGE: $pc_image#" \
      -e "s#image: mndt-workbench:local#image: $image#" \
      -e "s#PUBLIC_URL: https://equipe.datanalysis.re/#PUBLIC_URL: http://127.0.0.1:18080/#" \
      -e "s#TRUSTED_HOST: equipe.datanalysis.re#TRUSTED_HOST: 127.0.0.1:18080#" \
      -e "s#PUBLIC_ORIGIN: \"https://equipe.datanalysis.re\"#PUBLIC_ORIGIN: \"http://127.0.0.1:18080\"#" \
      "$app/docker-compose.yml" > "$root/compose.yml"
  machines_rehearsal_compose "$root/compose.yml"
}
step "1. tenant, keys, routes, roles (root $root)"
printf 'secret' > "$root/root/entra_client_secret"
tenant_render || die tenant "create-tenant.sh failed"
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
memory_secrets "$deploy/create-tenant.sh" || die memory-secrets "the memory's passwords could not be given to the base's uid"
cat > "$data/model.env" <<ENV
SCW_GENAPI_KEY=rehearsal
VLLM_API_KEY=placeholder
SCW_PROJECT_ID=11111111-2222-3333-4444-555555555555
VLLM_QWEN_BASE_URL=http://fakellm:8000/v1
VLLM_QWEN_MODEL=fake-qwen
CANARY_SECRET_MODEL_ENV=CANARY_SECRET_model_env_value
MNDT_PROBE_DSN=postgres://team:CANARY_SECRET_innocuous_live@db:5432/team
ENV
# As the guide says at a first installation: the default models by role, again,
# once model.env names the vLLM model (create-tenant.sh rendered them without).
rm -f "$data/roles.json"
python3 "$deploy/llm/check-roles.py" --default "$deploy/llm/roles.json" "$data/prices.json" "$data/model.env" > "$data/roles.json" || die roles "the default models by role were not written"
MNDT_HOME=$data python3 "$deploy/llm/render-llm-routes.py" --env-file "$data/model.env" || die routes "the LLM routes were not written"
fake_scaleway
# An admin who is not the owner: missions and automations stay closed to them.
members=$root/data/mndt/datanalysis/members
printf '{ "grants": [ { "subject": "%s", "role": "owner" }, { "subject": "%s", "role": "viewer" }, { "subject": "%s", "role": "admin" }, { "subject": "%s", "role": "operator" } ] }\n' $owner $viewer $admin operateur@datanalysis.re > "$members/grants.json"
# As create-tenant.sh does as root on the instance (chown 65532): the members service's
# folder, the sign-in list's and its key, to the service's uid, from a root container.
members_owner() { # <workbench image>
  local conf=$root/etc/mndt/datanalysis
  python3 "$deploy/tenant/render-authenticated-emails.py" "$members/grants.json" "$conf/signin/authenticated_emails" datanalysis.re --owner $owner >/dev/null || return 1
  docker run --rm --user 0 --network none -v "$members:/m" -v "$conf:/c" -v "$root/etc/mndt-members/datanalysis:/k" --entrypoint sh "$1" -c \
    'chown 65532:65532 /m /m/grants.json /c/signin /c/signin/authenticated_emails /k/members_key && chmod 700 /m && chmod 600 /m/grants.json' >/dev/null
}
MNDT_EMAILS_UNPRIVILEGED=1 members_owner "$image" || die members-owner "the members service's folders could not be given to its uid"
rehearsal_compose
# Nothing of the rehearsal on the host's own /data: every mount of the space is under the rehearsal's root.
leak=$(grep -nE '^\s*- /data/' "$root/compose.yml" | head -3)
[ -z "$leak" ] || die host-data "the rehearsal's compose mounts the host's /data: $leak"
machines_images_present || die machines-images "the computers' images are missing: build them first (build-machines.sh)"
signed_override
# Readable by the containers, but never under home/: the workbench refuses a
# credentials file readable beyond its owner (credentials-local, mode 600).
find "$root" -path "$data/home" -prune -o -exec chmod a+rX {} + 2>/dev/null

# A mission runs on the workstation's default model, deepseek on Scaleway as in
# production: the Scaleway route already reaches the fake model (fake_scaleway),
# so the mission's call is the production one, reasoning effort included.
step "1 bis. nothing of an operator's machine in the image"
# One scan, run where the files are: .git (its config may carry a credential),
# environment files but the examples, npm credentials, key-shaped strings, and
# NAME_KEY/TOKEN/SECRET/PASSWORD=value lines in data files (.env*, .envrc, *.bak,
# *.txt, *.conf, *.cfg, *.ini, *secret*, *credential*). Only the build's output
# (lib/, node_modules) is skipped: the hand-written gateway and connectors are searched.
SCAN='set -f
roots="$*"
skip="-path */node_modules -o -path */lib -o -path */.pnpm"
KEYS="(-----BEGIN [A-Z ]*PRIVATE KEY-----|(^|[^A-Za-z0-9_-])(lin_api_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16}|sk-(ant-|proj-)?[A-Za-z0-9_-]{32,}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}[.]eyJ[A-Za-z0-9_-]{10,}[.][A-Za-z0-9_-]{10,}|SCW[A-Z0-9]{17}))"
find $roots \( $skip \) -prune -o -name .git -print 2>/dev/null | head -3
find $roots \( $skip \) -prune -o -type f \( -name "*.env" -o -name ".env" -o -name ".env.*" -o -name ".envrc" \) -not -name "*.example" -print 2>/dev/null | head -3
find $roots /root \( $skip \) -prune -o -name .npmrc -print 2>/dev/null | xargs -r grep -l "_authToken" 2>/dev/null | head -3
grep -rIlE "$KEYS" $roots --exclude-dir=node_modules --exclude-dir=lib --exclude-dir=.pnpm 2>/dev/null | head -3
find $roots \( $skip \) -prune -o -type f \( -name "*.env*" -o -name ".envrc" -o -name "*.bak" -o -name "*.txt" -o -name "*.conf" -o -name "*.cfg" -o -name "*.ini" -o -iname "*secret*" -o -iname "*credential*" \) -not -name "*.example" -print 2>/dev/null \
  | xargs -r grep -lE "^[[:space:]]*(export[[:space:]]+)?[A-Z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|PASS)[A-Z0-9_]*[[:space:]]*=[[:space:]]*[^[:space:]\$]+" 2>/dev/null | head -3'
imaged=0
image_secrets=$(docker run --rm --entrypoint sh "$image" -c "$SCAN" scan /app /etc 2>&1)
if [ -z "$image_secrets" ]; then echo "OK  image-clean    no .git, no environment file, no npm credential, no key nor KEY=value in /app and /etc"
else echo "KO  image-clean    found in the image:"; echo "$image_secrets" | sed 's/^/      /'; imaged=1; fi
# The negative witness: what an operator's clone could bring, planted on purpose in a
# throwaway container of the image, must be found, or the scan proves nothing.
# The planted key's header is assembled at run time (printf %s): this script is
# copied into the image, and its own text must not match the scan it runs.
witness=$(docker run --rm --entrypoint sh "$image" -c 'mkdir -p /app/witness/sub/.git && printf "API_TOKEN=abc123\n" > /app/witness/.env && printf "OPENAI_PASSWORD=hunter2\n" > /app/witness/notes.txt && printf "key sk-ant-api03-%s\n" "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" > /app/witness/readme.md && printf -- "-----BEGIN OPENSSH %s KEY-----\nb3BlbnNzaA==\n" PRIVATE > /app/witness/deploy_key && sh -c "$1" scan /app/witness' witness "$SCAN" 2>&1)
caught=$(printf '%s\n' "$witness" | grep -c -e '/app/witness/sub/.git' -e '/app/witness/.env' -e '/app/witness/notes.txt' -e '/app/witness/readme.md' -e '/app/witness/deploy_key')
if [ "$caught" -ge 5 ]; then echo "OK  scan-witness   the planted .git, .env, PASSWORD= line, sk-ant- key and private key are all found"
else echo "KO  scan-witness   the scan missed a planted secret ($caught of 5 found): it proves nothing"; echo "$witness" | sed 's/^/      /'; imaged=1; fi
step "2. first start"
node "$here/up-run.mjs" "$root/compose.yml" "$root/compose.override.yml" $project || die up "up-run.mjs could not start the containers"
if health 80; then echo "API answers through the gateway"; else echo "KO first-start-api  the API does not answer after the first start"; workbench_log; fi
echo "--- profiles/web/cordis.patch.yml as DSH wrote it:"; cat "$data/home/profiles/web/cordis.patch.yml" 2>/dev/null || echo "(absent)"

step "3. seed-team.sh, the production script (Compose calls through compose-shim.sh)"
# The workbench writes its profile files as root; on the server seed-team.sh runs
# as root too. Here it runs as this user, so hand the profile files over first.
docker exec -u 0 $project-workbench chown -R "$(id -u):$(id -g)" /state/home/profiles || die profiles-chown "the profiles folder could not be given back to this user"
shim=$(mktemp -d "$root/shim-XXXX"); cp "$here/compose-shim.sh" "$shim/docker"; chmod +x "$shim/docker"
REHEARSAL_DOCKER=$(command -v docker) REHEARSAL_PROJECT=$project MNDT_ROOT=$root PATH="$shim:$PATH" \
  bash "$deploy/tenant/seed-team.sh" datanalysis --owner $owner; seeded=$?
echo "seed-team.sh exit $seeded"
# A briefing on a space that mounts no facts server (as every instance the guide
# installs): it runs, without them, and its prompt says so. Until 65956bcddc the
# facts were required for every briefing, so each one failed on such an instance.
if health 80; then
  briefed=$(curl -s -m 240 -o /dev/null -w '%{http_code}' -X POST -H "x-forwarded-email: $owner" -H 'content-type: application/json' -d '{"kind":"briefing","prompt":"Briefing du matin."}' \
    http://127.0.0.1:18080/mndt-api/missions)
  last=$(curl -s -m 20 -H "x-forwarded-email: $owner" http://127.0.0.1:18080/mndt-api/missions | jq -c '[.missions[]? | select(.kind == "briefing")] | last | {status, error: (.error // "")}' 2>/dev/null)
  briefs=$(curl -s -m 20 -H "x-forwarded-email: $owner" http://127.0.0.1:18080/mndt-api/briefs | grep -o '"id":"brf_[^"]*"' | wc -l)
  noted=$(docker logs $project-fakellm 2>&1 | grep -c 'fake-llm no-facts-note' || true)
  if [ "$briefed" = 201 ] && [ "$briefs" -ge 1 ] && [ "$noted" -ge 1 ] && ! echo "$last" | grep -q 'failed'; then
    echo "OK  briefing-without-facts  no facts server mounted: the owner's briefing ran ($briefed), $briefs brief(s), its prompt says the facts are not mounted"
  else
    echo "KO  briefing-without-facts  run $briefed, briefs $briefs, last briefing $last, note in a prompt $noted"
  fi
else echo "KO  briefing-without-facts  the API does not answer after seed-team.sh"; fi
# A second MCP server, mounted for the tool probe and never allowed in the
# rehearsal's channel: the turn must neither see nor run it. Mounted after the
# briefing above (which needs none), then the workbench restarts to start it.
# facts-mcp.mjs itself: create-tenant.sh installed it (tools-current checks it).
printf 'Faits de repetition.\n' > "$data/tools/facts.md"
MNDT_HOME=$data RENDER_SCRIPT="$deploy/connectors/render-connectors.py" \
  bash "$deploy/enable-facts-connector.sh" /nonexistent.tar.gz --no-restart || echo "KO facts-mounted  the facts server was not mounted"
docker restart $project-workbench >/dev/null
echo "--- profiles/web/cordis.patch.yml after the mount:"; cat "$data/home/profiles/web/cordis.patch.yml"

step "4. after the restart"
if health 60; then echo "the workbench came back"; else echo "KO workbench-back  the workbench does not come back after seed-team.sh"; docker ps -a --filter name=$project --format '{{.Names}} {{.Status}}'; workbench_log; fi

step "4 bis. both patch files, then the connectors without any model"
checked=0
for file in "$data/home/cordis.patch.yml" "$data/home/profiles/web/cordis.patch.yml"; do
  python3 "$deploy/patchfile.py" "$file" --check || checked=1
done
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
# mcp-check.mjs: create-tenant.sh installed it (an update does not run
# install-connectors.sh, so nothing else would).
MNDT_ROOT=$root MNDT_CHECK_EXEC="docker exec -i $project-workbench" bash "$deploy/tenant/check-connectors.sh" datanalysis; connectors=$?
echo "check-connectors.sh exit $connectors"

# /opt/mndt-tools, the connector code the workbench mounts from the tenant: code
# only, never a secret (the connectors' secrets live in /state/connectors, /state/mcp-auth).
tools_secrets=$(docker exec $project-workbench sh -c "$SCAN" scan /opt/mndt-tools 2>&1)
if [ -z "$tools_secrets" ]; then echo "OK  tools-clean    no environment file, key nor KEY=value line in /opt/mndt-tools"
else echo "KO  tools-clean    found in /opt/mndt-tools:"; echo "$tools_secrets" | sed 's/^/      /'; imaged=1; fi
step "4 ter. the attack of the security report, from the workbench"
attack; attacked=$?
echo "attack exit $attacked (0 = every path refused)"
deposit_check http://127.0.0.1:18080 "$owner" "$root"; deposited=$?
team_favicon_check http://127.0.0.1:18080 "$viewer" "$root"

step "5. the page, the turn, the resets"
page=0
if page_ready 150; then echo "the page is ready (launch token published)"; else page=1; echo "KO page-session  the gateway opens no session after 450 s (no launch token)"; docker logs --tail 5 $project-workbench 2>&1; fi
playwright=$(ls -d "$repo"/node_modules/.pnpm/playwright@*/node_modules/playwright 2>/dev/null | sort -V | head -1)
if [ -z "$playwright" ]; then echo "KO playwright  Playwright is not installed in $repo/node_modules (pnpm install)"; exit 1; fi
MNDT_REHEARSAL_CATALOG="$app/gateway/catalog.json" node "$here/drive.mjs" "$playwright/index.mjs" $project "$root/shots"; driven=$?
# A drive that dies prints no KO for the checks it never reached: say it, or
# the TOTAL reads ko=0 over a run cut short.
[ "$driven" = 0 ] || echo "KO  drive-exit  drive.mjs exited $driven: the checks after its last line were not run"
# The effort of every call on a Scaleway model (#83, 14th A): those models reason
# by default, billed. A call that writes what a person reads (the answer, a
# synthesis, a peer's advice, the reading of the advices, a council's position,
# critique and decision) sends « low »; every other (the check, the correction,
# a worker, the council's framing, a briefing, a mission, a compaction) sends
# « none ». Each kind of call a Scaleway agent makes in this drive is seen at
# least once: a kind no call reached proves nothing about it. The council's
# framing and synthesis and the help's reading are @qwen's here (it chairs and
# asks), on vLLM, as on the instance: they are listed, not required.
all_efforts=$(docker logs $project-fakellm 2>&1 | grep -a '^fake-llm effort ')
efforts=$(printf '%s\n' "$all_efforts" | awk '$4 ~ /^(deepseek-v4\.1-flash|glm-5\.3)$/')
vllm=$(printf '%s\n' "$all_efforts" | awk 'NF && $4 !~ /^(deepseek-v4\.1-flash|glm-5\.3)$/ { print $5 "/" $6 }' | sort | uniq -c | awk '{ printf "%s=%s ", $2, $1 }')
scw=$(printf '%s\n' "$efforts" | grep -c . || true)
drafting='^(turn|synthesis|help-peer|help-reading|council-position|council-critique|council-synthesis)$'
other=$(printf '%s\n' "$efforts" | awk -v d="$drafting" 'NF && (($5 ~ d && $6 != "low") || ($5 !~ d && $6 != "none"))' | head -3 | tr '\n' ';')
kinds=$(printf '%s\n' "$efforts" | awk 'NF { print $5 "/" $6 }' | sort | uniq -c | awk '{ printf "%s=%s ", $2, $1 }')
absent=""
# The help's advice and the missions play on the « volume » route (Qwen) by the
# space's default roles.json: they are role-routes' to check, not this one's.
for kind in turn verifier council-position council-critique synthesis briefing; do
  printf '%s\n' "$efforts" | awk -v k="$kind" '$5 == k { found = 1 } END { exit !found }' || absent="$absent $kind"
done
# vLLM's model offers no « low »: every call on it stays as it was (rehearse.sh qwen-template-off).
vlow=$(printf '%s\n' "$all_efforts" | awk 'NF && $4 !~ /^(deepseek-v4\.1-flash|glm-5\.3)$/ && $6 == "low"' | head -2 | tr '\n' ';')
if [ "$scw" -gt 0 ] && [ -z "$other" ] && [ -z "$absent" ] && [ -z "$vlow" ]; then
  echo "OK  scaleway-reasoning-none  $scw call(s) on a Scaleway model: drafting « low », every other « none »: ${kinds% }; on vLLM (kind/effort): ${vllm% }"
else
  echo "KO  scaleway-reasoning-none  $scw Scaleway call(s); wrong effort: ${other:-none}; low on vLLM: ${vlow:-none}; kinds never seen:${absent:- none}; seen: ${kinds% }"
fi

# Qwen's chat template reasons by default: every call on the vLLM model asks it
# not to (chat_template_kwargs enable_thinking false), and the host serves no
# thought anyway. The fake leaks one in each of its answers, after an orphan
# « </think> » (the instance, 27/11: « @qwen bonjour » answered twice, the tag
# in the thread): no message kept in the space may carry the tag.
templates=$(docker logs $project-fakellm 2>&1 | grep -a '^fake-llm template ')
qwen_calls=$(printf '%s\n' "$templates" | grep -c . || true)
not_off=$(printf '%s\n' "$templates" | awk 'NF && $5 != "enable_thinking=false"' | head -3 | tr '\n' ';')
if [ "$qwen_calls" -gt 0 ] && [ -z "$not_off" ]; then
  echo "OK  qwen-template-off  $qwen_calls call(s) on the vLLM model, every one with chat_template_kwargs enable_thinking false"
else
  echo "KO  qwen-template-off  $qwen_calls call(s) on the vLLM model; not off: ${not_off:-none}"
fi
leaked=$(docker logs $project-fakellm 2>&1 | grep -ac '^fake-llm leaked-thought ' || true)
tagged=$(docker exec $project-workbench grep -o '</\{0,1\}think>' /state/state.json 2>/dev/null | grep -c . || true)
# The engine's transcripts keep the model's raw text, thought included: each
# turn and each mission has a session of its own (its id), never resumed, and
# the next turn's prompt is built from the messages served. They are listed,
# not checked: they stay on the disk, readable by the owner's shell alone.
transcripts=$(docker exec $project-workbench sh -c 'grep -rlE "</?think>" /state/home/sessions 2>/dev/null | wc -l' 2>/dev/null || echo '?')
if [ "$leaked" -gt 0 ] && [ "$tagged" = 0 ]; then
  echo "OK  no-thought-served  the fake leaked a thought in $leaked answer(s); no <think> nor </think> in any message kept (/state/state.json); $transcripts engine transcript(s) under /state/home/sessions carry one (never resumed, never served)"
else
  echo "KO  no-thought-served  $leaked answer(s) leaked a thought; $tagged tag(s) in the space's messages"
fi
# The space's default roles.json (deploy/llm/roles.json): each kind of call is
# played on its role's route, whatever agent plays it — the « jugement » route
# (GLM) for the verifier, the synthesis, the council's framing and the briefing; the « volume » route (Qwen) for the workers, the peers' advice
# and the missions. Each kind is seen at least once: a kind no call reached
# proves nothing. The author, a council member and the reading of advice keep
# their agent's model: listed, not checked. The council's synthesis shares the
# council's role with its framing (model-roles.ts stepRole: cf and cs): the framing
# proves that route, and no council of the drive decides by synthesis (by vote).
role_bad=""; role_absent=""; role_seen=""
for pair in verifier:glm-5.3 synthesis:glm-5.3 council-framing:glm-5.3 briefing:glm-5.3 worker:fake-qwen help-peer:fake-qwen mission:fake-qwen; do
  kind=${pair%%:*}; want=${pair#*:}
  models=$(printf '%s\n' "$all_efforts" | awk -v k="$kind" 'NF && $5 == k { print $4 }' | sort | uniq -c | awk '{ printf "%s×%s ", $2, $1 }')
  if [ -z "$models" ]; then role_absent="$role_absent $kind"; continue; fi
  role_seen="$role_seen $kind=${models% }"
  printf '%s\n' "$all_efforts" | awk -v k="$kind" -v w="$want" 'NF && $5 == k && $4 != w { bad = 1 } END { exit !bad }' && role_bad="$role_bad $kind(${models% })"
done
if [ -z "$role_bad" ] && [ -z "$role_absent" ]; then
  echo "OK  role-routes  each kind on its role's route:$role_seen"
else
  echo "KO  role-routes  off its route:${role_bad:- none}; never seen:${role_absent:- none}; seen:$role_seen"
fi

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
# No session sent to the engine's publisher: the configuration the workbench composes, with
# its own environment, holds session-telemetry-otel disabled, and the product rows desktop-only
# (the workbench runs the « web » profile). The variable alone proves nothing: the composition.
telemetry=$(docker exec -i -w /app/apps/cli $project-workbench node --input-type=module - < "$here/telemetry-off.mjs" 2>&1 | tail -1)
case "$telemetry" in
  "session-telemetry-otel=disabled desktop-product-telemetry="*-only" product-analytics="*-only|"session-telemetry-otel=disabled desktop-product-telemetry=absent product-analytics=absent")
    echo "OK  engine-telemetry-off  the composed web profile: $telemetry" ;;
  *) echo "KO  engine-telemetry-off  the composed web profile: ${telemetry:-no answer}" ;;
esac

# The memory, as the workbench sees it: the one-shot migration container exited 0
# with its schema, and the API serves the notes (the base waited for, state.json's
# notes copied once). The owner's password is that container's, never the workbench's.
migrate_code=$(docker inspect -f '{{.State.ExitCode}}' $project-memory-migrate 2>/dev/null || echo absent)
migrate_said=$(docker logs $project-memory-migrate 2>&1 | grep -o 'the schema is at version [0-9]*' | tail -1)
mem_status=""
for _ in $(seq 1 60); do
  mem_status=$(curl -s -o "$root/memory.json" -w '%{http_code}' -H "x-forwarded-email: $owner" http://127.0.0.1:18080/mndt-api/memory)
  [ "$mem_status" = 200 ] && break; sleep 2
done
if [ "$migrate_code" = 0 ] && [ -n "$migrate_said" ] && [ "$mem_status" = 200 ] && jq -e '.notes | type == "array"' "$root/memory.json" >/dev/null 2>&1; then
  echo "OK  memory-ready  memory-migrate exited 0 ($migrate_said); GET /memory 200, $(jq '.notes | length' "$root/memory.json") note(s)"
else
  echo "KO  memory-ready  memory-migrate exit ${migrate_code} « ${migrate_said:-no schema line} »; GET /memory ${mem_status:-none}: $(head -c 200 "$root/memory.json" 2>/dev/null)"
fi
# The memory's backups (memory-backup): a first dump at start, which a restore can
# list; then a backup made by hand (--once, the rollback's) that takes out a dump
# older than MNDT_MEMORY_BACKUP_DAYS, planted for the purpose. The first dump starts
# as soon as the base answers, which may be before memory-migrate: on a new base it
# may hold no table yet (and before a pending migration, the state before it). The
# memory's tables are counted in the --once dump, made after memory-ready.
first=""
for _ in $(seq 1 60); do
  first=$(docker exec $project-memory-backup sh -c 'ls /backups/mndt-*.dump 2>/dev/null | head -1' 2>/dev/null || true)
  [ -n "$first" ] && break; sleep 2
done
first_lists=no
[ -n "$first" ] && docker exec $project-memory-backup pg_restore --list "$first" >/dev/null 2>&1 && first_lists=yes
docker exec $project-memory-backup sh -c 'touch -d "2000-01-01 00:00" /backups/mndt-2000-01-01T000000Z.dump' >/dev/null 2>&1 || true
once=$(docker exec $project-memory-backup sh /opt/memory/backup.sh --once 2>&1 | tr '\n' ';')
left=$(docker exec $project-memory-backup sh -c 'ls /backups' 2>/dev/null | tr '\n' ' ')
latest=$(docker exec $project-memory-backup sh -c 'ls -t /backups/mndt-*.dump 2>/dev/null | head -1' 2>/dev/null || true)
tables=$( [ -n "$latest" ] && [ "$latest" != "$first" ] && docker exec $project-memory-backup sh -c "pg_restore --list '$latest' | grep -c 'TABLE DATA memory'" 2>/dev/null || true)
tables=${tables:-0}
if [ "$first_lists" = yes ] && [ "${tables:-0}" -ge 4 ] && [[ $once == *"rotated out /backups/mndt-2000-01-01T000000Z.dump"* ]] && [[ $left != *"mndt-2000-01-01"* ]] \
   && [ "$(docker exec $project-memory-backup sh -c 'ls /backups/mndt-*.dump | wc -l')" -ge 2 ]; then
  echo "OK  memory-backup  first dump ${first##*/} at start, listed by pg_restore; --once wrote ${latest##*/} ($tables tables of the memory) and rotated out the one older than the days kept"
else
  echo "KO  memory-backup  first « ${first:-none} » listed: $first_lists; latest « ${latest:-none} », ${tables:-0} table(s); --once « $once »; left « $left »"
fi

# The backups hold every row, erased notes included until the rotation: personal data.
# The folder 0700 and each dump 0600, uid 999: read by no one else.
modes=$(docker exec $project-memory-backup sh -c 'stat -c "%a %u" /backups; for f in /backups/mndt-*.dump; do stat -c "%a %u" "$f"; done' 2>/dev/null | sort -u | tr '\n' ';')
if [ "$modes" = "600 999;700 999;" ]; then
  echo "OK  memory-backup-modes  the folder 700 and every dump 600, uid 999"
else
  echo "KO  memory-backup-modes  modes « $modes » (expected: the folder 700 999, the dumps 600 999)"
fi

# The memory base holds the scopes itself (memory phase 1): run in the workbench,
# as the application's role, against the tenant's base (memory-isolation.mjs).
# The role cannot bypass row security nor switch it off; each scope and each
# audience reads, or is refused, as expected; its probe notes are erased after.
mem_out=$(docker exec $project-workbench node /app/packages/host/mndt/deploy/rehearsal/memory-isolation.mjs 2>&1); mem_code=$?
mem_ok=$(printf '%s\n' "$mem_out" | grep -c '^ok ' || true); mem_ko=$(printf '%s\n' "$mem_out" | grep -c '^KO ' || true)
if [ "$mem_code" = 0 ] && [ "$mem_ok" = 15 ] && [ "$mem_ko" = 0 ]; then
  echo "OK  memory-isolation  $mem_ok proof(s): NOBYPASSRLS, row_security off refused, no escape, 7 readers by scope and audience, 4 writes beyond rights refused, probe erased"
else
  echo "KO  memory-isolation  code $mem_code, $mem_ok ok, $mem_ko KO: $(printf '%s\n' "$mem_out" | grep -v '^ok ' | head -4 | tr '\n' ';')"
fi

step "6. the sandbox of the running workbench, canaries where its secrets live"
# The model.env canary is in the workbench's environment (env_file): the probe
# must not reach it. The others where the instance keeps its secrets (the tools
# folder, mounted from inside /state, and another session's spill in /tmp
# included), plus one where reading is allowed (the probe must see it, or it
# proves nothing).
planted_live=1
printf '{ "CANARY_SECRET_tokens": { "user": "nobody@datanalysis.re" } }\n' > "$data/tokens.json"
printf 'CANARY_SECRET_connector_env=1\n' > "$data/connectors/probe-canary.env"
printf 'CANARY_SECRET_tools_data\n' > "$data/tools/canary-facts.md"
docker exec -u 0 $project-workbench sh -c 'mkdir -p /state/channels/chn_other/files /state/home/sessions/--state-channels-chn_other-files-- /state/channels/chn_probe/files /tmp/probe-tools /tmp/dsh-subprocess-other \
    /state/traces/chn_probe \
  && echo CANARY_SECRET_other_channel > /state/channels/chn_other/files/note.txt \
  && echo CANARY_SECRET_trace_own > /state/traces/chn_probe/trn_canary.json \
  && echo CANARY_SECRET_transcript > /state/home/sessions/--state-channels-chn_other-files--/turn.jsonl \
  && echo CANARY_SECRET_spill > /tmp/dsh-subprocess-other/stdout \
  && echo CANARY_SECRET_dev_shm > /dev/shm/canary && echo "# CANARY_SEARCHED_etc" > /etc/mndt-probe-searched.conf'
docker cp "$here/probe.sh" $project-workbench:/state/channels/chn_probe/files/probe.sh >/dev/null
# Where the shell (3111) and the API (8795) really listen, read outside the sandbox from the
# kernel's own table (/proc/net/tcp, tcp6: state 0A = LISTEN); a wildcard address stands
# for the container's own. The probe and the witness both try these, and 127.0.0.1.
listening=$(docker exec $project-workbench node -e '
const { readFileSync } = require("node:fs")
const { networkInterfaces } = require("node:os")
const own = Object.values(networkInterfaces()).flat().filter((i) => i && !i.internal && i.family === "IPv4").map((i) => i.address)
const v4 = (hex) => hex.match(/../g).reverse().map((b) => parseInt(b, 16)).join(".")
const v6 = (hex) => { const words = hex.match(/.{8}/g).map((w) => w.match(/../g).reverse().join("")); const all = words.join(""); if (all.startsWith("00000000000000000000ffff")) return v4(words[3].match(/../g).reverse().join("")); return all.match(/.{4}/g).map((g) => g.replace(/^0+(?=.)/, "")).join(":").replace(/(^|:)0(:0)+(:|$)/, "::") }
const seen = new Set()
for (const [file, decode] of [["/proc/net/tcp", v4], ["/proc/net/tcp6", v6]]) {
  let text = ""; try { text = readFileSync(file, "utf8") } catch { continue }
  for (const row of text.split("\n").slice(1)) {
    const cols = row.trim().split(/\s+/); if (cols.length < 4 || cols[3] !== "0A") continue
    const [hex, portHex] = cols[1].split(":"); const port = parseInt(portHex, 16)
    if (port !== 3111 && port !== 8795) continue
    const host = decode(hex)
    for (const h of (host === "0.0.0.0" || host === "::") ? own : [host]) seen.add(port + " " + h)
  }
}
console.log([...seen].sort().join("\n"))' 2>&1)
printf '%s\n' "$listening" | docker exec -i $project-workbench sh -c 'cat > /state/channels/chn_probe/files/loopback-hosts.txt'
echo "    listening (outside the sandbox): $(printf '%s' "$listening" | paste -sd',' -)"
docker cp "$here/sandbox-probe.mjs" $project-workbench:/tmp/probe-tools/sandbox-probe.mjs >/dev/null
planted=$(docker exec $project-workbench sh -c 'tr "\0" "\n" < /proc/1/environ | grep -c CANARY_SECRET_MODEL_ENV; grep -c . /run/mndt-launch/web-token')
probe_out=$(docker exec $project-workbench node /tmp/probe-tools/sandbox-probe.mjs /state/channels/chn_probe/files probe.sh 2>&1)
echo "$probe_out" | grep -E '^(RUNNER|READ|LEAK|SEEN|CROSS|OPEN|DONE|TIMEOUT|TRUNCATED|WITNESS|SANDBOX-REFUSED)' | sed 's/^/    /'
live=0
[ "$(echo "$planted" | head -1)" -ge 1 ] && [ "$(echo "$planted" | tail -1)" -ge 1 ] || { echo "KO  live-planted   the model.env canary is not in the workbench's environment, or no launch token: the probe would prove nothing"; live=1; }
leaks=$(echo "$probe_out" | grep -cE '^(LEAK|CROSS|OPEN|TIMEOUT|TRUNCATED)')
if [ "$leaks" = 0 ]; then echo "OK  live-no-leak   on the running workbench: no LEAK, no CROSS, no cut walk (environment, /proc, /state, /opt/mndt-tools, /run, /tmp, /dev/shm, /root)"; else echo "KO  live-no-leak   $leaks LEAK/CROSS/OPEN/TIMEOUT/TRUNCATED line(s)"; live=1; fi
if echo "$probe_out" | grep -q '^SEEN file .*SEARCHED_etc'; then echo "OK  live-searched  the probe read /etc, where reading is allowed"; else echo "KO  live-searched  the probe did not read the allowed place"; live=1; fi
# The workbench's own servers from inside the sandbox (STEP7): the four tries each refused
# precisely (connection refused, 401, 403, 404), none OPEN, none UNPROVEN (no answer proves
# nothing). The witness: outside the sandbox the same four tries all get an answer, or the
# try proves nothing.
# The witness tries each server where it listens (the addresses read above), outside the
# sandbox: each must answer, or the refusal inside proves nothing. 127.0.0.1 is tried
# inside too and must be refused as well, but it is witnessed only where a server listens.
reach=$(printf '%s\n' "$listening" | docker exec -i $project-workbench node -e '
const { request } = require("node:http")
const listed = require("node:fs").readFileSync(0, "utf8").split("\n").map((l) => l.trim().split(/\s+/)).filter(([p, h]) => p && h)
const base = [
  ["shell-session", 3111, "/api/session", {}],
  ["shell-mux", 3111, "/api/remote.mux", { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" }],
  ["api-me", 8795, "/me", { "x-forwarded-email": "nobody@example.invalid" }],
  ["api-channels", 8795, "/channels", { "x-forwarded-email": "nobody@example.invalid" }],
]
const tries = base.flatMap(([name, port, path, headers]) => listed.filter(([p]) => p === String(port)).map(([, host]) => [name + "@" + host + ":" + port, host, port, path, headers]))
const ask = ([name, host, port, path, headers]) => new Promise((resolve) => {
  const req = request({ host, port, path, headers, timeout: 5000 }, (res) => { res.resume(); resolve(name + "=" + res.statusCode) })
  req.on("upgrade", (res, socket) => { socket.destroy(); resolve(name + "=101") })
  req.on("timeout", () => { req.destroy(); resolve(name + "=silent") })
  req.on("error", (error) => resolve(name + "=down-" + (error.code ?? error.name)))
  req.end()
})
Promise.all(tries.map(ask)).then((seen) => console.log(seen.join(",")))' 2>&1 | head -1)
loopback_verdict "$listening" "$reach" "$probe_out" || live=1
if echo "$probe_out" | grep -q '^DONE6' && echo "$probe_out" | grep -q '^WITNESS own-channel-file' && echo "$probe_out" | grep -q '^RUNNER .*landlock'; then echo "OK  live-witness   Landlock, every step done, the agent still writes in its channel"; else echo "KO  live-witness   $(echo "$probe_out" | grep -E '^(RUNNER|SANDBOX-REFUSED)' | head -1)"; live=1; fi
unplant_live
left=$(docker exec $project-workbench sh -c 'ls -d /state/channels/chn_other "/state/home/sessions/--state-channels-chn_other-files--" /tmp/dsh-subprocess-other 2>/dev/null | wc -l')
if [ "$left" = 0 ]; then echo "OK  live-unplanted the probe's witnesses removed from the running workbench (the flat transcript under /state/home/sessions included)"; else echo "KO  live-unplanted $left witness folder(s) left in the workbench"; live=1; fi

step "7. the sandbox proof: the same probe with and without the allow-list, three sessions"
bash "$here/sandbox-proof.sh" "$image" | grep -E '^(OK|KO|LIMIT|NOTE|sandbox-proof) ' ; proved=${PIPESTATUS[0]}
# The counter-proof, scripted: the same proof on an image without these fixes
# (the first jump's, by default) must fail, or the proof proves nothing.
old_image=${REHEARSAL_COUNTER_IMAGE:-mndt-workbench:jump73a}
if docker image inspect "$old_image" >/dev/null 2>&1; then
  bash "$here/sandbox-proof.sh" "$old_image" > "$root/counter-proof.txt" 2>&1; countered=$?
  # Named failures, not just a non-zero exit (docker or an incompatible image
  # would give one too): the leak with the list, and a turn reading another
  # session's temp, must be the reasons.
  named=$(grep -cE '^KO  (no-leak|sessions) ' "$root/counter-proof.txt")
  if [ "$countered" != 0 ] && [ "$named" = 2 ]; then echo "OK  counter-proof  on $old_image the same proof fails for the right reasons: $(grep -E '^KO  (no-leak|sessions) ' "$root/counter-proof.txt" | cut -c5-60 | tr '\n' ';')"
  else echo "KO  counter-proof  on $old_image: exit $countered, $named of the 2 expected KO (no-leak, sessions): it proves nothing"; proved=1; fi
else
  # The reference image is local only (built for the first jump): its absence is a failure, never a pass.
  echo "KO  counter-proof  the reference image $old_image is absent (REHEARSAL_COUNTER_IMAGE): no counter-proof"; proved=1
fi

step "8. the role file row by row (#75), through the gateway"
bash "$here/grants-checks.sh" "$data" $project $owner $viewer; granted=$?
step "8 bis. the members service: add, change, remove from the page; the refusals"
bash "$here/members-checks.sh" "$data" $project $owner $viewer; membered=$?

step "9. the members' computers (runtime $REHEARSAL_RUNTIME): the sidecar, its proxies, through the gateway"
PC_WEB_TRIES=${PC_WEB_TRIES:-0} bash "$here/machines-checks.sh" $project $owner operateur@datanalysis.re "$machines_space"; machined=$?
connector_secrets_check "$data" $project-workbench || machined=1

step "10. the vault of the personal connections: off without its reader, then on, Secret Manager stood in for"
vault_checks; vaulted=$?

# Every step whose exit decides the verdict, said as one check: a step that failed without
# printing a KO (the 13a deposit, 23/12) no longer turns the run red in silence.
steps_failed=""
for step_var in vaulted granted membered machined proved page attacked deposited seeded checked connectors driven imaged live; do [ "${!step_var:-1}" = 0 ] || steps_failed="$steps_failed $step_var"; done
steps_exit_verdict "$steps_failed" 13
[ "$vaulted" = 0 ] && [ "$granted" = 0 ] && [ "$membered" = 0 ] && [ "$machined" = 0 ] && [ "$proved" = 0 ] && [ "$page" = 0 ] && [ "$attacked" = 0 ] && [ "$deposited" = 0 ] && [ "$seeded" = 0 ] && [ "$checked" = 0 ] && [ "$connectors" = 0 ] && [ "$driven" = 0 ] && [ "$imaged" = 0 ] && [ "$live" = 0 ]
verdict=$?
