#!/usr/bin/env bash
# The members service (contrat-membres.md), on the running rehearsal stack,
# through the signing proxy and the gateway as a browser reaches them:
#   members-checks.sh <data folder> <compose project> <owner> <viewer>
# Adds a member, changes their role, removes them; checks the role table, the
# sign-in list, the page's view and the refusals. Leaves the table as it found
# it. Prints one OK/KO line per check; exits with the number of KO.
set -uo pipefail
data=${1:?data folder}; project=${2:?project}; owner=${3:?owner}; viewer=${4:?viewer}
base=http://127.0.0.1:18080/mndt-api
origin=http://127.0.0.1:18080
members=$(dirname "$data")/members
signin=$(dirname "$(dirname "$(dirname "$(dirname "$data")")")")/etc/mndt/datanalysis/signin
image=$(docker inspect -f '{{.Config.Image}}' $project-workbench)
newcomer=recette-membres@datanalysis.re
ko=0; okc=0
check() { if [ "$2" = 1 ]; then echo "OK  $1  $3"; okc=$((okc + 1)); else echo "KO  $1  $3"; ko=$((ko + 1)); fi; }
# As root in a throwaway container: both files belong to the service's uid.
as_root_cat() { docker run --rm --user 0 --network none -v "$1:/f:ro" --entrypoint cat "$image" "/f/$2" 2>/dev/null; }
listed() { as_root_cat "$signin" authenticated_emails | grep -cx "$1"; }
held() { as_root_cat "$members" grants.json | jq -r --arg s "$1" '[.grants[] | select(.subject == $s) | .role] | join(",")'; }
# POST a role change as a person. Prints "<status> <body>".
change() { # <who> <grant|revoke> <json> [extra curl args]
  local who=$1 route=$2 body=$3; shift 3
  curl -s -w '\n%{http_code}' -X POST -H "x-forwarded-email: $who" -H "origin: $origin" -H 'content-type: application/json' \
    "$@" --data "$body" "$base/members/$route" | { out=$(cat); echo "$(echo "$out" | tail -1) $(echo "$out" | sed '$d' | tr -d '\n')"; }
}
status() { curl -s -o /dev/null -w '%{http_code}' -H "x-forwarded-email: $1" "$base$2"; }
table_before=$(as_root_cat "$members" grants.json | sha256sum | cut -c1-16)

# 1. The workbench reads both, writes neither, and never holds the key.
wrote=$(docker exec $project-workbench sh -c 'touch /run/mndt-members/x 2>/dev/null && echo yes; touch /run/mndt-signin/x 2>/dev/null && echo yes' | grep -c yes)
key=$(docker exec $project-workbench sh -c 'test -e /run/secrets/mndt-members && echo present || echo absent')
check members-workbench-reads "$([ "$wrote" = 0 ] && [ "$key" = absent ] && echo 1)" "writes in the two folders: $wrote, the service's key: $key"

# 2. Refusals: another origin, not JSON, a viewer, an agent's command from the workbench.
cross=$(change $owner grant "{\"subject\":\"$newcomer\",\"role\":\"viewer\"}" -H 'origin: https://evil.example' | cut -d' ' -f1)
plain=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "x-forwarded-email: $owner" -H "origin: $origin" -H 'content-type: text/plain' --data '{}' "$base/members/grant")
byviewer=$(change $viewer grant "{\"subject\":\"$newcomer\",\"role\":\"viewer\"}" | cut -d' ' -f1)
inside=$(docker exec $project-workbench sh -c 'curl -s -o /dev/null -w "%{http_code}" -m 5 -X POST -H "content-type: application/json" --data "{}" http://members:8090/grant || echo unreachable')
check members-refusals "$([ "$cross" = 403 ] && [ "$plain" = 415 ] && [ "$byviewer" = 403 ] && [ "$inside" != 200 ] && echo 1)" \
  "other origin $cross, text/plain $plain, viewer $byviewer, from the workbench to the service $inside"
check members-nothing-written "$([ "$(listed $newcomer)" = 0 ] && [ -z "$(held $newcomer)" ] && echo 1)" "after the refusals: not in the table nor in the list"

# 3. Add, then change the role: the table, the list, the page.
added=$(change $owner grant "{\"subject\":\"$newcomer\",\"role\":\"viewer\",\"name\":\"Recette\"}")
check members-grant "$([ "${added%% *}" = 200 ] && grep -q '"signIn":"ready"' <<<"$added" && grep -q '"recorded":true' <<<"$added" && echo 1)" "$added"
check members-grant-files "$([ "$(held $newcomer)" = viewer ] && [ "$(listed $newcomer)" = 1 ] && echo 1)" "table: $(held $newcomer), in the list: $(listed $newcomer)"
page=$(curl -s -H "x-forwarded-email: $owner" "$base/members" | jq -c --arg s "$newcomer" '.members[] | select(.subject == $s) | {role, name, canSignIn, revoke: .can.revoke}')
check members-page "$([ "$page" = '{"role":"viewer","name":"Recette","canSignIn":true,"revoke":true}' ] && echo 1)" "$page"
check members-newcomer-served "$([ "$(status $newcomer /channels)" = 200 ] && echo 1)" "/channels as the newcomer: $(status $newcomer /channels)"
changed=$(change $owner grant "{\"subject\":\"$newcomer\",\"role\":\"operator\"}")
check members-change "$([ "${changed%% *}" = 200 ] && [ "$(held $newcomer)" = operator ] && echo 1)" "$(held $newcomer): $changed"

# 4. Remove: closing, out of the list, refused by the API at once.
removed=$(change $owner revoke "{\"subject\":\"$newcomer\"}")
check members-revoke "$([ "${removed%% *}" = 200 ] && grep -q '"sessions":"closing"' <<<"$removed" && echo 1)" "$removed"
check members-revoke-files "$([ -z "$(held $newcomer)" ] && [ "$(listed $newcomer)" = 0 ] && echo 1)" "table: « $(held $newcomer) », in the list: $(listed $newcomer)"
check members-revoked-refused "$([ "$(status $newcomer /channels)" = 403 ] && echo 1)" "/channels as the removed member: $(status $newcomer /channels)"
check members-last-owner "$([ "$(change $owner revoke "{\"subject\":\"$owner\"}" | cut -d' ' -f1)" = 409 ] && echo 1)" "the owner removing themself: refused"

# 5. Nothing erased without an explicit removal (C on #233, second pass): N1 to N4.
# A connection planted for a person (their vault folder), then the follower's pass (30 s).
original=$(as_root_cat "$members" grants.json)
folder_of() { printf '%s' "$1" | sha256sum | cut -c1-32; }
plant() { docker run --rm --user 0 --network none -v "$data:/state" --entrypoint sh "$image" -c "mkdir -p /state/vault/$(folder_of "$1") && echo '{}' > /state/vault/$(folder_of "$1")/brevo.json" >/dev/null 2>&1; }
planted() { docker run --rm --user 0 --network none -v "$data:/state:ro" --entrypoint sh "$image" -c "test -e /state/vault/$(folder_of "$1")/brevo.json && echo yes || echo no" 2>/dev/null; }
put_table() { docker run --rm --user 0 --network none -e T="$1" -v "$members:/m" --entrypoint sh "$image" -c 'printf "%s\n" "$T" > /m/grants.json && chown 65532:65532 /m/grants.json && chmod 600 /m/grants.json' >/dev/null 2>&1; }
# A removal written in the ledger as the service writes it, without the table holding it.
ledger_removal() {
  local id; id=$(python3 -c 'import os,time; n=int(time.time()*1000); d="0123456789abcdefghijklmnopqrstuvwxyz"; s=""
while n: n,r=divmod(n,36); s=d[r]+s
print("chg_"+s+"_"+os.urandom(6).hex())')
  docker run --rm --user 0 --network none -e ID="$id" -e S="$1" -e A="$owner" -v "$members:/m" --entrypoint sh "$image" -c \
    'printf "{\"id\":\"%s\",\"state\":\"intended\",\"subject\":\"%s\",\"actor\":\"%s\",\"at\":\"x\",\"before\":\"viewer\",\"after\":null}\n{\"id\":\"%s\",\"state\":\"applied\",\"at\":\"x\"}\n" "$ID" "$S" "$A" "$ID" >> /m/changes.jsonl && chown 65532:65532 /m/changes.jsonl' >/dev/null 2>&1
}
pass() { sleep 35; }
journalled() { curl -s -H "x-forwarded-email: $owner" "$base/events?limit=500" | jq --arg s "$1" '[(.events // .)[]? | select(.action == "member.role" and .subject == $s)] | length' 2>/dev/null; }
plant "$viewer"
with_viewer_invalid=$(jq -c --arg s "$viewer" '.grants |= map(if .subject == $s then .role = "viewr" else . end)' <<<"$original")
put_table "$with_viewer_invalid"; pass
check members-n1-invalid-row "$([ "$(planted "$viewer")" = yes ] && echo 1)" "the viewer on an invalid row, no removal: their connection still there ($(planted "$viewer"))"
ledger_removal "$viewer"; pass
check members-n1-removal-invalid-row "$([ "$(planted "$viewer")" = yes ] && echo 1)" "a removal in the ledger, the viewer still on an invalid row: still there ($(planted "$viewer"))"
put_table '{"grants":[]}'; ledger_removal "$viewer"; pass
check members-n2-empty-table "$([ "$(planted "$viewer")" = yes ] && echo 1)" "a removal in the ledger, the table empty: still there ($(planted "$viewer"))"
put_table "$original"; pass
check members-n3-back "$([ "$(planted "$viewer")" = yes ] && echo 1)" "the table back with the viewer: their removals abandoned, still there ($(planted "$viewer"))"
before_journal=$(journalled "$viewer")
docker exec $project-workbench sh -c 'rm -f "$(dirname "$DSH_MNDT_STATE")/member-changes.json"' >/dev/null 2>&1
pass
check members-n4-progress-lost "$([ "$(planted "$viewer")" = yes ] && [ "$(journalled "$viewer")" = "$before_journal" ] && echo 1)" \
  "member-changes.json removed: the viewer's connection $(planted "$viewer"), their journal lines $before_journal -> $(journalled "$viewer")"
# The real way: a newcomer added, connected, removed from the page: erased.
change $owner grant "{\"subject\":\"$newcomer\",\"role\":\"viewer\"}" >/dev/null; plant "$newcomer"
change $owner revoke "{\"subject\":\"$newcomer\"}" >/dev/null; sleep 2
check members-removal-erases "$([ "$(planted "$newcomer")" = no ] && echo 1)" "removed from the page: the newcomer's connection erased ($(planted "$newcomer") left)"
docker run --rm --user 0 --network none -v "$data:/state" --entrypoint sh "$image" -c "rm -rf /state/vault/$(folder_of "$viewer")" >/dev/null 2>&1
# D: the ledger cannot be written: the removal cuts access all the same, says the erasing is not
# recorded, and the service writes it again by itself; the workbench then erases.
ledger_mode() { docker run --rm --user 0 --network none -v "$members:/m" --entrypoint sh "$image" -c "touch /m/changes.jsonl && chown 65532:65532 /m/changes.jsonl && chmod $1 /m/changes.jsonl" >/dev/null 2>&1; }
change $owner grant "{\"subject\":\"$newcomer\",\"role\":\"viewer\"}" >/dev/null; plant "$newcomer"
ledger_mode 400
cut_off=$(change $owner revoke "{\"subject\":\"$newcomer\"}")
cut_status=$(status $newcomer /channels)
ledger_mode 600; sleep 8; pass
check members-d-ledger-unwritable "$([ "${cut_off%% *}" = 200 ] && grep -q '"erasure":"not-recorded"' <<<"$cut_off" && [ "$cut_status" = 403 ] && [ "$(planted "$newcomer")" = no ] && echo 1)" \
  "removal with the ledger read-only: « $cut_off », the person answered $cut_status; the ledger writable again: their connection erased ($(planted "$newcomer") left)"

unerased() { curl -s -H "x-forwarded-email: $owner" "$base/members" | jq -r '(.unerased // []) | join(",")'; }
# C1: removed while the ledger is read-only, then put back: the addition waits for the
# ledger; once writable, the person comes back and keeps their connection.
change $owner grant "{\"subject\":\"$newcomer\",\"role\":\"viewer\"}" >/dev/null; plant "$newcomer"
ledger_mode 400
cut_off=$(change $owner revoke "{\"subject\":\"$newcomer\"}")
back_refused=$(change $owner grant "{\"subject\":\"$newcomer\",\"role\":\"viewer\"}")
ledger_mode 600
back=$(change $owner grant "{\"subject\":\"$newcomer\",\"role\":\"viewer\"}"); pass
check members-c-removed-then-back "$(grep -q '"erasure":"not-recorded"' <<<"$cut_off" && grep -q 'ledger-unwritable' <<<"$back_refused" && [ "${back%% *}" = 200 ] \
  && [ "$(held $newcomer)" = viewer ] && [ "$(status $newcomer /channels)" = 200 ] && [ "$(planted "$newcomer")" = yes ] && echo 1)" \
  "removal not recorded « ${cut_off:0:120} », put back while read-only: « ${back_refused:0:120} », then: ${back%% *}, role $(held $newcomer), connection kept ($(planted "$newcomer"))"
# C2: a removal not recorded, then the members service restarts (the lines owed are lost):
# nothing is deduced from the table; the page lists the person, and removing them again
# with erase: true records the removal, and the workbench erases.
ledger_mode 400
change $owner revoke "{\"subject\":\"$newcomer\"}" >/dev/null
docker restart $project-members >/dev/null 2>&1; sleep 5
ledger_mode 600; pass
kept=$(planted "$newcomer"); listed_unerased=$(unerased)
plain_again=$(change $owner revoke "{\"subject\":\"$newcomer\"}")
erased_again=$(change $owner revoke "{\"subject\":\"$newcomer\",\"erase\":true}"); pass
check members-c-restart-erase-again "$([ "$kept" = yes ] && grep -q "$newcomer" <<<"$listed_unerased" && grep -q 'not-member' <<<"$plain_again" \
  && [ "${erased_again%% *}" = 200 ] && grep -q '"erasure":"recorded"' <<<"$erased_again" && [ "$(planted "$newcomer")" = no ] && ! grep -q "$newcomer" <<<"$(unerased)" && echo 1)" \
  "after the restart: connection $kept, unerased « $listed_unerased »; again without erase: ${plain_again%% *}; with erase: « ${erased_again:0:120} », connection left: $(planted "$newcomer")"
# C3: erase: true on a person still present, and on the instance's owner: refused, nothing changed.
on_present=$(change $owner revoke "{\"subject\":\"$viewer\",\"erase\":true}")
on_owner=$(change $owner revoke "{\"subject\":\"$owner\",\"erase\":true}")
check members-c-erase-refused "$(grep -q 'still-member' <<<"$on_present" && [ "${on_owner%% *}" = 403 ] && [ "$(held $viewer)" = viewer ] && echo 1)" \
  "erase on the viewer: « ${on_present:0:120} », on the owner: « ${on_owner:0:120} », the viewer still $(held $viewer)"

table_after=$(as_root_cat "$members" grants.json | sha256sum | cut -c1-16)
check members-table-back "$([ "$table_before" = "$table_after" ] && echo 1)" "the role table: $table_before before, $table_after after"
echo "members-checks: $okc OK, $ko KO"
exit $ko
