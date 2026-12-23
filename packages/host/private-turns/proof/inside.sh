#!/bin/sh
# Inside the container: the workbench of the image, the proof's plugins, one
# scenario, then the search. Nothing leaves the container.
set -eu
here=/app/packages/host/private-turns
modules=$here/node_modules/@deepseek-ai
mkdir -p "$modules" /state/home /state/work /run/mndt-launch
cp /proof/*.mjs "$here/"
printf '{"type":"module","name":"private-turns-proof"}' > "$here/package.json"
for pair in cordis:vendor/cordis dsh-llm:packages/llm/llm schemastery:vendor/schemastery dsh-tools:packages/core/tools dsh-session:packages/core/session \
  dsh-session-persistence:packages/session/session-persistence dsh-session-persistence-jsonl:packages/session/session-persistence-jsonl \
  dsh-session-projection-cache:packages/session/session-projection-cache dsh-spill:packages/spill/spill dsh-spill-local:packages/spill/spill-local \
  dsh-attachment-local:packages/attachment/attachment-local dsh-client-ui-governance:packages/client/ui-governance; do
  ln -sfn "/app/${pair#*:}" "$modules/${pair%%:*}"
done
cp /proof/patch.yml /state/home/cordis.patch.yml
export DSH_HOME=/state/home DSH_MNDT_STATE=/state/state.json DSH_MNDT_TOKENS_FILE=/state/tokens.json \
  DSH_MNDT_IDENTITY=preuve@example.test DSH_MNDT_LOCAL_OWNER=preuve@example.test PROOF_KEY=none
LOG=/run/mndt-launch/web.log
node "$here/model.mjs" > /run/model.log 2>&1 &
node /app/apps/cli/lib/bin.js web --host 127.0.0.1 --port 3111 --no-open > "$LOG" 2>&1 &
web=$!
end='PROOF done'
[ "$PROOF_SCENARIO" = killed ] && end='PROOF ready to be killed'
# An ordinary turn does not end when stopped while its model answers (nothing of it is changed here).
[ "$PROOF_SCENARIO$PROOF_PRIVATE" = stopped0 ] && end='PROOF stop asked'
n=0
until grep -q "$end" "$LOG"; do
  n=$((n + 1))
  if [ $n -gt 90 ] || ! kill -0 $web 2>/dev/null || grep -q '^private-turns.*rror' "$LOG"; then echo 'PROOF never ended'; tail -40 "$LOG"; break; fi
  sleep 1
done
# While it still runs: what a clean stop would sweep away is on the disk until then.
echo '-- running'; node "$here/scan.mjs" /state /tmp /run /root /var/tmp /dev/shm
if [ "$PROOF_SCENARIO" = killed ]; then
  # Once right at the kill, as a machine that stops leaves its disk; then after a restart that recovers.
  kill -9 $web; wait $web 2>/dev/null || true
  echo '-- at the kill'; node "$here/scan.mjs" /state /tmp /run /root /var/tmp /dev/shm
  PROOF_SCENARIO=none node /app/apps/cli/lib/bin.js web --host 127.0.0.1 --port 3111 --no-open > "$LOG.2" 2>&1 &
  web=$!; sleep 15
fi
kill $web 2>/dev/null || true; wait $web 2>/dev/null || true
grep -ah '^PROOF' "$LOG" /run/model.log | sort | uniq -c
# What the engine keeps of the turn, file by file, whether or not the marker is in it.
find /state /tmp -type f \( -path '*sessions*' -o -path '*projcache*' -o -path '*spill*' -o -path '*attachment*' \) | sed 's/^/KEPT /'
echo '-- after the end'
node "$here/scan.mjs" /state /tmp /run /root /var/tmp /dev/shm
grep -aEi 'warn|error' "$LOG" | head -${PROOF_WARNINGS:-0} || true
