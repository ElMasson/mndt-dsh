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
