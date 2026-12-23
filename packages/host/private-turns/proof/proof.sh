#!/bin/bash
# The proof of the private turns: a unique marker in a request, a thought, a
# tool's arguments, its results and a provider's error, then a search of every
# file the workbench may write, after five kinds of turns; and the same turns
# without the module's protection, where the marker must be found.
# Usage: proof.sh <workbench image> [scenario ...]. One container at a time, no network.
set -euo pipefail
image=$1; shift
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../../.." && pwd)
out=$(mktemp -d); trap 'rm -rf "$out"' EXIT
esbuild=$(ls -d "$repo"/node_modules/.pnpm/esbuild@0.28.*/node_modules/esbuild/bin/esbuild | tail -1)
bundle() { "$esbuild" "$1" --bundle --format=esm --platform=node --external:@deepseek-ai/* --log-level=warning --outfile="$out/$2"; }
bundle "$repo/packages/host/private-turns/src/index.ts" private-turns.mjs
bundle "$repo/packages/host/mndt/src/runner.ts" runner.mjs
cp "$here"/{model,driver,scan}.mjs "$here"/inside.sh "$out/"
patch() { # $1: with the module or not
  cat <<'Y'
- id: llm-pi-ai
  config:
    providers:
      proof:
        displayName: Proof
        apiKeyEnv: PROOF_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:8000/v1
        compat: {supportsStore: false, supportsDeveloperRole: false}
        models: [{id: proof, name: Proof, contextWindow: 256000, maxTokens: 8192, reasoningEfforts: false}]
- id: agent-default-model
  config: {provider: proof, model: proof}
Y
  if [ "$1" = module ]; then sed "s#'@deepseek-ai/dsh-host-private-turns'#../../app/packages/host/private-turns/private-turns.mjs#" "$here/../cordis.patch.yml"; fi
  cat <<'Y'
- insert:
    - id: private-turns-proof
      name: ../../app/packages/host/private-turns/driver.mjs
Y
}
failed=0
# A search that finds nothing proves nothing unless the turn went where it should.
expect() { # $1: what, $2: pattern
  if grep -qE "$2" "$out/said"; then echo "ok   $1"; else echo "KO   $1"; failed=1; fi
}
run() { # $1: scenario, $2: module|none, $3: private 1|0
  patch "$2" > "$out/patch.yml"
  echo "=== $1, $2, private=$3"
  docker run --rm --network none --name "private-turns-proof-$$" -v "$out:/proof:ro" --entrypoint sh \
    -e PROOF_MARK="mk$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')" -e PROOF_SCENARIO="$1" -e PROOF_PRIVATE="$3" \
    -e PROOF_WARNINGS="${PROOF_WARNINGS:-0}" "$image" /proof/inside.sh > "$out/said" 2>&1 || true
  cat "$out/said"
  if [ "$2$3" = none1 ]; then
    expect 'the turn is refused, unrun' 'turn failed: Refusal'
    expect 'nothing was written' '^SCAN [0-9]+ files, 0 with'
    return
  fi
  expect 'both results reached the model, marker and all' 'PROOF model read 2 results, 2 with the marker'
  case $1 in
    normal) expect 'the turn answered' 'turn answered: true' ;;
    stopped) if [ "$3" = 1 ]; then expect 'the turn was stopped' 'turn failed: Error: turn stopped'; else expect 'the stop was asked' 'PROOF stop asked'; fi ;;
    error) expect 'the turn failed' 'turn failed: ' ;;
    titled) expect 'the title was asked, marker and all' 'PROOF side-call with the marker'; expect 'the turn ended' 'titled turn ended' ;;
    killed) expect 'the engine was killed answering' 'ready to be killed' ;;
  esac
  if [ "$3" = 1 ]; then
    if grep -q '^FOUND' "$out/said"; then echo 'KO   the marker is nowhere'; failed=1; else expect 'the marker is nowhere' '^SCAN [0-9]+ files, 0 with'; fi
    expect 'the image was refused' 'image refused'
    if grep -q '^KEPT' "$out/said"; then echo 'KO   the engine keeps no file of the turn'; failed=1; else echo 'ok   the engine keeps no file of the turn'; fi
  else
    expect 'the marker is found in the session' '^FOUND .*/sessions/.*jsonl'
    expect 'the marker is found in the spilled result' '^FOUND .*dsh-spill'
    expect 'a row of its projections is kept' '^KEPT .*projcache'
    expect 'the image was kept' 'image kept'
  fi
}
for scenario in "${@:-normal stopped error killed titled}"; do
  for one in $scenario; do
    run "$one" module 1
    run "$one" none 0
  done
done
run normal none 1   # the module is not mounted: refused
run normal module 0 # an ordinary turn under the module: written as ever
[ $failed = 0 ] && echo "TOTAL OK" || { echo "TOTAL KO"; exit 1; }
