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

table_after=$(as_root_cat "$members" grants.json | sha256sum | cut -c1-16)
check members-table-back "$([ "$table_before" = "$table_after" ] && echo 1)" "the role table: $table_before before, $table_after after"
echo "members-checks: $okc OK, $ko KO"
exit $ko
