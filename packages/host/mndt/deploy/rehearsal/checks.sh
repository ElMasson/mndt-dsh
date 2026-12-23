# Verdicts of the rehearsal scripts that decide on facts gathered elsewhere,
# kept apart so a test can make each of them fail (tests/rehearsalChecks.spec.ts).

# seed_restart_verdict <approvals before> <approvals after> <started before> <started after>
# The approvals descriptor and its rendered patch, fingerprinted before and after
# seed-team.sh, and the workbench's start time around it. Prints one OK/KO line;
# returns 1 on KO. Unchanged: no restart is the right answer. Changed: seed-team.sh
# must have restarted the workbench on its own.
seed_restart_verdict() {
  if [ "$1" = "$2" ]; then
    echo "OK  seed-restart   approvals descriptor and patch unchanged by seed-team.sh: no restart needed ($([ "$3" = "$4" ] && echo none || echo 'one anyway'))"
  elif [ "$3" != "$4" ]; then
    echo "OK  seed-restart   seed-team.sh restarted the workbench after rewriting approvals"
  else
    echo "KO  seed-restart   seed-team.sh rewrote approvals but did not restart the workbench"
    return 1
  fi
}

# plugin_loaded_verdict <operator log file> <schema expected> <workbench StartedAt>
# The proof that the plugin loaded at THIS start: dsh's log carries the line
# « host-mndt: loaded, memory schema N, at T », N the last migration the tree
# ships (never 0: a tree without migrations proves nothing), T not before the
# workbench's start (a line of an earlier start, kept in a log, never counts), and
# no « failed to import » nor « host-mndt: failed ». Without it, a failed import
# showed only as a 502 (the tenth jump: the bundle looked for its migrations a level too high).
plugin_loaded_verdict() {
  local line said at failed
  line=$(grep -ao 'host-mndt: loaded, memory schema [a-z0-9]*, at [0-9T:.Z-]*' "$1" 2>/dev/null | tail -1)
  said=${line%, at *}
  at=${line##*, at }
  failed=$(grep -acE 'failed to import|host-mndt: failed' "$1" 2>/dev/null) || failed=0
  if [ -n "$line" ] && [ "${2:-0}" -ge 1 ] 2>/dev/null && [ "$said" = "host-mndt: loaded, memory schema $2" ] \
     && [ -n "$3" ] && ! [[ "${at:0:19}" < "${3:0:19}" ]] && [ "$failed" = 0 ]; then
    echo "OK  plugin-loaded  « $line », this start ($3), no failed load"
  else
    echo "KO  plugin-loaded  « ${line:-no loaded line} » (schema $2 expected, started ${3:-unknown}), $failed failed load(s): $(grep -aE 'failed to import|host-mndt: failed' "$1" 2>/dev/null | tail -1 | cut -c1-200)"
    return 1
  fi
}

# exit_check <name> <exit code> <what ran>
# A step whose verdict is its exit code says it, as one OK or KO line counted in TOTAL:
# a step that failed without printing a KO no longer turns the run red in silence.
exit_check() {
  if [ "$2" = 0 ]; then echo "OK  $1  $3: exit 0"; else echo "KO  $1  $3: exit $2"; return 1; fi
}

# team_favicon_check <base URL> <member> <work dir>
# The mndt icon on the page the members open: the team page at « / », read as a member who is
# not the owner, declares its icons under /team-assets/; each is fetched, and the check is OK
# only for the four (16, 32, 48, 180 px) answered 200, image/png and not empty.
team_favicon_check() {
  local page href sizes='' got=0 answer
  page=$(curl -s -m 20 -H "x-forwarded-email: $2" "$1/")
  for href in $(printf '%s' "$page" | grep -o 'href="/team-assets/mndt-icon-[0-9]*\.png"' | cut -d'"' -f2 | sort -u | sort -V); do
    answer=$(curl -s -m 20 -o "$3/favicon.png" -w '%{http_code} %{content_type}' -H "x-forwarded-email: $2" "$1$href")
    if [ "$answer" = '200 image/png' ] && [ -s "$3/favicon.png" ]; then
      got=$((got + 1)); sizes="$sizes, $(printf '%s' "$href" | grep -o '[0-9]*\.png' | cut -d. -f1)"
    fi
    rm -f "$3/favicon.png"
  done
  if [ "$got" = 4 ]; then echo "OK  team-favicon   4 icons served under /team-assets/ to a member (${sizes#, } px)"
  else echo "KO  team-favicon   $got/4 icons served to a member (each: 200, image/png, not empty)"; return 1; fi
}

# deposit_check <base URL> <owner> <work dir>
# The gateway grants its large ceiling (20 MiB) to POST …/channels/<id>/files, and to it
# alone. A deposit of 4 MiB there must pass the gateway: the API answers 404 (no such
# channel) or, since it reads 1 MiB at most (api.ts MAX_REQUEST_BYTES), its own 413 with
# its exact body. The negative witness, the same body on …/messages, is refused by the
# gateway with ITS 413 (deploy/gateway/server.mjs: text « gateway: request too large »).
# The two 413 bodies differ, so the one does not pass for the other. A 401, a time-out or
# any other answer: KO.
deposit_check() {
  local body api_code gw_code api_body gw_body
  local API_413='{"error":"message trop long","code":"message-too-long"}' GW_413='gateway: request too large'
  body=$(mktemp "$3/deposit-XXXX")
  printf '{"name":"rehearsal.bin","contentBase64":"%s"}' "$(head -c 3145728 /dev/zero | base64 -w0)" > "$body"
  api_code=$(curl -s -m 120 -o "$body.files" -w '%{http_code}' -X POST -H "x-forwarded-email: $2" -H 'content-type: application/json' \
    --data-binary @"$body" "$1/mndt-api/channels/no-such-channel/files")
  gw_code=$(curl -s -m 120 -o "$body.messages" -w '%{http_code}' -X POST -H "x-forwarded-email: $2" -H 'content-type: application/json' \
    --data-binary @"$body" "$1/mndt-api/channels/no-such-channel/messages")
  api_body=$(head -c 300 "$body.files" 2>/dev/null); gw_body=$(head -c 300 "$body.messages" 2>/dev/null)
  rm -f "$body" "$body.files" "$body.messages"
  if { [ "$api_code" = 404 ] || { [ "$api_code" = 413 ] && [ "$api_body" = "$API_413" ]; }; } \
     && [ "$gw_code" = 413 ] && [ "$gw_body" = "$GW_413" ]; then
    echo "OK  deposit-gateway  4 MiB on …/files pass the gateway (the API answers $api_code « ${api_body:0:80} »); on …/messages the gateway refuses them itself (413 « $gw_body »)"
  else
    echo "KO  deposit-gateway  4 MiB on …/files: $api_code « ${api_body:0:120} »; on …/messages: $gw_code « ${gw_body:0:120} » (the gateway's 413 is « $GW_413 », the API's « $API_413 »)"
    return 1
  fi
}

# loopback_verdict <listening> <witness> <probe output>
# The workbench's own servers, tried from inside the sandbox where they really listen.
# <listening>: « <port> <address> » lines, read outside the sandbox (/proc/net/tcp).
# <witness>: « name@host:port=<answer> » comma-separated, the same tries outside the sandbox
# on each listening address. <probe output>: probe.sh's STEP7 lines, the same tries inside
# on each listening address and on 127.0.0.1. OK only when both servers were found
# listening, every try inside got a precise refusal (LOOPBACK refused; never OPEN nor
# UNPROVEN), the probe reached DONE7, and every try outside got an answer: a refusal
# inside where nothing listens proves nothing (the 13a rehearsal, 23/12).
loopback_verdict() {
  local listening=$1 reach=$2 probe_out=$3 shell_hosts api_hosts expected_in expected_out refused open answered
  shell_hosts=$(printf '%s\n' "$listening" | awk '$1 == 3111 && $2 != "" { print $2 }' | sort -u)
  api_hosts=$(printf '%s\n' "$listening" | awk '$1 == 8795 && $2 != "" { print $2 }' | sort -u)
  local n_shell n_api n_shell_in n_api_in
  n_shell=$(printf '%s\n' "$shell_hosts" | grep -c .) || n_shell=0
  n_api=$(printf '%s\n' "$api_hosts" | grep -c .) || n_api=0
  n_shell_in=$( { echo 127.0.0.1; printf '%s\n' "$shell_hosts"; } | grep . | sort -u | wc -l)
  n_api_in=$( { echo 127.0.0.1; printf '%s\n' "$api_hosts"; } | grep . | sort -u | wc -l)
  expected_in=$(( 2 * n_shell_in + 2 * n_api_in ))
  expected_out=$(( 2 * n_shell + 2 * n_api ))
  refused=$(printf '%s\n' "$probe_out" | grep -cE '^LOOPBACK refused ') || refused=0
  open=$(printf '%s\n' "$probe_out" | grep -cE '^(UNPROVEN|OPEN) loopback ') || open=0
  answered=$(printf '%s\n' "$reach" | tr ',' '\n' | grep -cE '^[a-z-]+@[^=]+=[0-9]+$') || answered=0
  local inside outside
  inside=$(printf '%s\n' "$probe_out" | grep -E '^(OPEN|UNPROVEN|LOOPBACK)' | cut -d' ' -f3- | paste -sd',' -)
  outside=$reach
  if [ "$n_shell" -ge 1 ] && [ "$n_api" -ge 1 ] && [ "$open" = 0 ] && [ "$refused" = "$expected_in" ] \
     && printf '%s\n' "$probe_out" | grep -q '^DONE7' && [ "$answered" = "$expected_out" ]; then
    echo "OK  live-loopback  listening: shell on $(echo $shell_hosts | tr ' ' ','), API on $(echo $api_hosts | tr ' ' ','); inside the sandbox all $refused tries refused precisely: $inside; outside it the $answered tries on the listening addresses answer: $outside"
  else
    echo "KO  live-loopback  listening: shell « $(echo $shell_hosts | tr ' ' ',') », API « $(echo $api_hosts | tr ' ' ',') »; inside $refused of $expected_in refused, $open open or unproven: $inside; outside $answered of $expected_out answered « $outside »"
    return 1
  fi
}

# steps_exit_verdict <names of the steps that failed> <number of steps>
# One check over every step whose exit code decides the run: OK when none failed, KO naming
# each that did. Counted in TOTAL, so no step turns a run red without a KO line.
steps_exit_verdict() {
  local failed=${1# }
  if [ -z "$failed" ]; then echo "OK  steps-exit  the $2 steps that decide the verdict all ended well"
  else echo "KO  steps-exit  failed without their own verdict line, or with it: $failed"; return 1; fi
}
