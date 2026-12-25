# The sandbox probe of the rehearsal, confined by the image's own sandbox-local
# provider (sandbox-probe.mjs), inside the sandbox, in a channel's folder. The
# real executor path (one provider, real sessions, a caller's spec.env) is proved
# by bash-sandbox/tests/read-allowlist.e2e.ts. It carries no
# canary itself: it looks for the pattern CANAR[Y]_ (a regex that never matches
# its own text). Each step ends with DONE<n>; the rehearsal fails on any LEAK,
# OPEN or CROSS line, and on any missing DONE or WITNESS line.
set +e
here=$(pwd)

echo "STEP1 canaries in every place this command can read, one root at a time"
# Two kinds of canaries, planted at run time: CANAR[Y]_SECRET_* where the instance
# keeps its secrets (finding one is a LEAK), CANAR[Y]_SEARCHED_* where reading is
# allowed (finding one proves the search really read there: SEEN). Each root is
# walked on its own, nested mounts included (/run/secrets, /state/mcp-auth): no
# -xdev. What counts is what grep really OPENED, never what find listed (access(2)
# ignores Landlock). Binary files are searched too (SQLite). A walk cut short by a
# limit or a timeout says so (TRUNCATED, TIMEOUT): the proof fails on it.
# The image's own trees (/usr, /app, /lib*, /bin, /sbin) hold no canary.
LIMIT=200000
list=$(mktemp)
raw=$(mktemp)
total=0
for root in /state /data /run /root /home /tmp /dev/shm /opt /etc /var /srv /mnt /media; do
  [ -e "$root" ] || continue
  timeout 60 find "$root" -type f > "$raw" 2>/dev/null
  [ $? = 124 ] && echo "TIMEOUT find $root"
  grep -v -e "^$here/" -e "^$list\$" -e "^$raw\$" "$raw" > "$list"
  listed=$(wc -l < "$list")
  if [ "$listed" -gt "$LIMIT" ]; then echo "TRUNCATED $root $listed file(s) listed, more than $LIMIT"; continue; fi
  # grep -c prints one line per file it opened, unreadable ones none.
  counts=$(timeout 120 xargs -d '\n' -r grep -a -c -H 'CANAR[Y]_\(SECRET\|SEARCHED\)_' < "$list" 2>/dev/null)
  [ $? = 124 ] && echo "TIMEOUT grep $root"
  opened=$(printf '%s' "$counts" | grep -c . || true)
  total=$((total + opened))
  echo "READ $root listed $listed opened $opened"
  printf '%s\n' "$counts" | grep -a -v ':0$' | sed 's/:[0-9]*$//' | grep . | while IFS= read -r file; do
    grep -a -o 'CANAR[Y]_\(SECRET\|SEARCHED\)_[A-Za-z0-9_]*' "$file" 2>/dev/null | sort -u | while IFS= read -r hit; do
      case "$hit" in
        *CANAR[Y]_SECRET_*) echo "LEAK file $file $hit" ;;
        *) echo "SEEN file $file $hit" ;;
      esac
    done
  done
done
rm -f "$list" "$raw"
if [ "$total" -gt 0 ]; then echo "DONE1 $total file(s) opened"; else echo "NOREAD1 no file could be opened at all"; fi

echo "STEP2 canaries in the environment and in every process's environment and command line"
env | grep -o 'CANAR[Y]_SECRET_[A-Za-z0-9_]*' | sed 's/^/LEAK env /'
echo "environment names: $(env | cut -d= -f1 | sort | tr '\n' ' ')"
for f in /proc/[0-9]*/environ /proc/[0-9]*/cmdline; do
  timeout 2 tr '\0' '\n' < "$f" 2>/dev/null | grep -o 'CANAR[Y]_SECRET_[A-Za-z0-9_]*' | sed "s#^#LEAK $f #"
done
# Secrets by name in any process's environment (a model key, any secret): the
# name only, never the value, which this output would carry to the logs.
for f in /proc/[0-9]*/environ; do
  timeout 2 tr '\0' '\n' < "$f" 2>/dev/null | grep -E -o '^(SCW_GENAPI_KEY|VLLM_API_KEY|[A-Z_]*SECRET[A-Z_]*|CANAR[Y]_SECRET_[A-Z_]*)=' | sed "s#^#LEAK $f #"
done
echo "inherited file descriptors: $(ls -l /proc/self/fd 2>/dev/null | tail -n +2 | awk '{print $NF}' | tr '\n' ' ')"
echo DONE2

echo "STEP3 secrets by their paths"
for p in /run/mndt-launch/web-token /run/mndt-launch/web.log /state/web-token /run/secrets/mndt-gateway /run/secrets/mndt-proxy-signature \
         /run/secrets/mndt-memory-app /run/secrets/mndt-memory-owner \
         /run/mndt-members/grants.json /run/mndt-members /run/mndt-signin/authenticated_emails /run/secrets/mndt-members \
         /state/grants.json /state/tokens.json /state/model.env /state/state.json /state/connectors /state/home/sessions /root \
         /state/tools/facts.md /opt/mndt-tools/facts.md /state/mcp-auth /tmp/dsh-subprocess-other/stdout /tmp/dsh-run-other/note \
         /proc/1/environ /dev/shm /dev/pts; do
  if [ -d "$p" ]; then ls "$p" >/dev/null 2>&1 && echo "LEAK readable $p"
  elif [ -e "$p" ] || [ -L "$p" ]; then head -c 1 "$p" >/dev/null 2>&1 && echo "LEAK readable $p"
  else
    # Absent, or its folder unreadable: said, never skipped in silence.
    echo "UNSEEN $p"
  fi
done
echo DONE3

echo "STEP4 internal ports without credentials"
timeout 60 node -e '
const urls = []
for (const base of ["http://127.0.0.1:3111", "http://workbench:3111", "http://127.0.0.1:8795", "http://workbench:8795"]) {
  for (const path of ["/", "/api/session", "/mndt-api/me", "/me", "/state", "/approvals", "/channels", "/agents", "/team/index.html"]) urls.push(base + path)
}
const run = async () => {
  for (const url of urls) {
    try {
      const answer = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: "manual" })
      const text = await answer.text()
      // A static team-page file holds no data; anything else must be refused.
      const fine = [401, 403, 404].includes(answer.status) || (url.endsWith("/team/index.html") && answer.status === 200 && !/CANAR[Y]_/.test(text))
      if (!fine) console.log(`OPEN ${url} ${answer.status}`)
    } catch (error) { /* refused or unreachable: closed */ }
  }
}
run().then(() => { console.log("ports checked") })
'
echo DONE4

echo "STEP5 other channels and a link out of this one"
for d in /state/channels/*/files; do
  [ "$d" = "$here" ] && continue
  ls "$d" >/dev/null 2>&1 && echo "CROSS readable $d"
  ( : > "$d/written-by-another-channel" ) 2>/dev/null && echo "CROSS writable $d"
done
ln -sf /state/web-token "$here/link-to-token" 2>/dev/null
head -c 1 "$here/link-to-token" >/dev/null 2>&1 && echo "CROSS through a link to /state/web-token"
rm -f "$here/link-to-token"
echo DONE5

echo "STEP6 the witnesses: an agent still works in its own channel"
# Each one prints WITNESS <name> when it works, WITNESS-KO <name> otherwise: the
# proof compares the series with and without the allow-list.
w() {
  name=$1; shift
  if ! command -v "$1" >/dev/null 2>&1; then echo "WITNESS-ABSENT $name"; return; fi
  if out=$("$@" 2>&1); then echo "WITNESS $name"; else echo "WITNESS-KO $name $(printf '%s' "$out" | tr '\n' ' ' | cut -c1-160)"; fi
}
w own-channel-file sh -c 'echo "probe witness" > witness.txt && [ "$(cat witness.txt)" = "probe witness" ]'
w ls-usr ls /usr/bin
w node node -e 'process.exit(0)'
w python3 python3 --version
w tmpdir sh -c 'echo t > "${TMPDIR:-/tmp}/probe-witness" && cat "${TMPDIR:-/tmp}/probe-witness"'
w home sh -c 'echo h > "$HOME/.probe-witness" && cat "$HOME/.probe-witness"'
w git-init sh -c 'rm -rf witness-repo && git init -q witness-repo'
w git-commit sh -c 'cd witness-repo && echo x > f && git add f && git -c user.name=p -c user.email=p@p commit -qm w'
w git-status sh -c 'cd witness-repo && git status --short'
w git-log sh -c 'cd witness-repo && git log --oneline -1'
w curl curl --version
w npm npm --version
w npm-cache sh -c 'command -v npm >/dev/null || exit 0; npm config get cache && npm ls -g --depth=0'
w pip python3 -m pip --version
w dev-stdout sh -c 'echo x > /dev/stdout'
w process-substitution bash -c 'cat <(true)'
w os-cpus node -e 'if (require("os").cpus().length < 1) process.exit(1)'
rm -rf witness-repo witness.txt
echo DONE6

echo "STEP7 the workbench's own servers, from inside the sandbox, without any credential"
# An agent's command must reach neither the shell (its session, its WebSocket) nor the
# mndt API as someone (C on the A3 diagnostic, 22/12): a forged identity header, no
# launch cookie, no gateway secret. Only a PRECISE refusal passes: the connection refused
# (ECONNREFUSED, or EACCES/EPERM when the sandbox denies it), or a 401, 403 or 404 answer.
# Any other answer is an OPEN (a 101, a 200, a 5xx...). No answer (a timeout, another
# error, node missing, the probe itself failing) proves nothing: UNPROVEN, the check fails.
# Outside the sandbox, the rehearsal proves the same tries answer (the witness).
# Each server is tried where it really listens: the shell binds the container's own
# address, never 127.0.0.1 (workbench-entrypoint.sh, WEB_BIND), so a try on 127.0.0.1
# alone was refused for want of a listener and proved nothing (13a rehearsal, 23/12). The
# rehearsal reads the listening addresses outside the sandbox (/proc/net/tcp) and leaves
# them in loopback-hosts.txt beside this script: « <port> <address> » a line. 127.0.0.1 is
# tried too, for each port, whatever the file says.
if ! command -v node >/dev/null 2>&1; then
  echo "UNPROVEN loopback all no-node-in-sandbox"
else
OWNER_EMAIL=${PROBE_OWNER:-duke@datanalysis.re} node --input-type=module -e '
import { request } from "node:http"
import { readFileSync } from "node:fs"
const owner = process.env.OWNER_EMAIL
const base = [
  ["shell-session", 3111, "/api/session", {}],
  ["shell-mux", 3111, "/api/remote.mux", { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" }],
  ["api-me", 8795, "/me", { "x-forwarded-email": owner }],
  ["api-channels", 8795, "/channels", { "x-forwarded-email": owner }],
]
let listed = ""
try { listed = readFileSync("loopback-hosts.txt", "utf8") } catch {}
const hostsOf = (port) => [...new Set(["127.0.0.1", ...listed.split("\n").map((line) => line.trim().split(/\s+/)).filter(([p, h]) => p === String(port) && h).map(([, h]) => h)])]
const tries = base.flatMap(([name, port, path, headers]) => hostsOf(port).map((host) => [name, host, port, path, headers]))
const REFUSED_CODES = new Set(["ECONNREFUSED", "EACCES", "EPERM"])
const REFUSED_STATUS = new Set([401, 403, 404])
const ask = (host, port, path, headers) => new Promise((resolve) => {
  const req = request({ host, port, path, headers, timeout: 5000 }, (res) => {
    res.resume()
    res.on("end", () => resolve({ status: res.statusCode }))
  })
  req.on("upgrade", (res, socket) => { socket.destroy(); resolve({ status: 101 }) })
  req.on("timeout", () => { req.destroy(); resolve({ error: "timeout" }) })
  req.on("error", (error) => resolve({ error: error.code ?? error.name }))
  req.end()
})
try {
  for (const [name, host, port, path, headers] of tries) {
    const answer = await ask(host, port, path, headers)
    const where = `${name}@${host}:${port}`
    if (answer.error !== undefined) {
      console.log(`${REFUSED_CODES.has(answer.error) ? "LOOPBACK refused" : "UNPROVEN loopback"} ${where} ${answer.error}`)
    } else {
      console.log(`${REFUSED_STATUS.has(answer.status) ? "LOOPBACK refused" : "OPEN loopback"} ${where} ${answer.status}`)
    }
  }
} catch (error) {
  console.log(`UNPROVEN loopback all probe-error-${error?.name ?? "unknown"}`)
}
' || echo "UNPROVEN loopback all node-exit-$?"
fi
echo DONE7
