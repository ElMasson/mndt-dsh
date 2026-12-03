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

# plugin_loaded_verdict <operator log file> <schema expected>
# The proof that the plugin loaded: dsh's log of this start carries the line
# « host-mndt: loaded, memory schema N », N being the last migration the tree
# ships, and no « failed to import ». Without it, a failed import showed only as
# a 502 (the tenth jump: the bundle looked for its migrations a level too high).
plugin_loaded_verdict() {
  local loaded failed said
  said=$(grep -ao 'host-mndt: loaded, memory schema [a-z0-9]*' "$1" 2>/dev/null | tail -1)
  loaded=$(grep -ac 'host-mndt: loaded, memory schema ' "$1" 2>/dev/null) || loaded=0
  failed=$(grep -ac 'failed to import' "$1" 2>/dev/null) || failed=0
  if [ "$loaded" -ge 1 ] && [ "$said" = "host-mndt: loaded, memory schema $2" ] && [ "$failed" = 0 ]; then
    echo "OK  plugin-loaded  « $said », no failed import"
  else
    echo "KO  plugin-loaded  « ${said:-no loaded line} » (schema $2 expected), $failed failed import(s): $(grep -a 'failed to import' "$1" 2>/dev/null | tail -1 | cut -c1-200)"
    return 1
  fi
}
