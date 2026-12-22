# The vault of the members' personal connections, rehearsed (sourced by rehearse.sh).
#
# A stand-in for Scaleway's Secret Manager (fake-secret-manager.mjs) runs beside the
# stack from its first start; the workbench reaches it only once the tenant has a
# reader's file. The proof, on the running stack, through the gateway:
#   vault-off          without /etc/mndt/<slug>/vault-reader.env: nothing of the vault in
#                      the compose, « the personal connections are off » said, every row
#                      unusable (the eleventh's behaviour, kept);
#   vault-mounted      the file put (mode 600) and create-tenant.sh run again: the reader
#                      mounted read-only in the workbench alone, its variables set;
#   vault-loaded       the workbench recreated reads the key (« vault key loaded (version 1) »);
#   vault-connect      a key typed (POST /me/connections/qonto/key, 204) is sealed on disk
#                      (mode 600, folder 700, never in clear) and read back as connected;
#   vault-masked       the same key pasted in a thread is kept masked, never in clear;
#   vault-down-503     the stand-in stopped and the workbench restarted: the key cannot be
#                      read, the row is unusable, a message of its writer and a new key
#                      answer 503 vault-unavailable, the text never echoed;
#   vault-back         the stand-in back, the workbench restarted: the same file opens again;
#   vault-connectors   under each connector's Landlock grants, neither the reader nor the
#                      sealed files are readable (the workbench reads both: the witness);
#   vault-no-key-logs  neither the typed key, the vault's key nor the reader's token in any
#                      log (the workbench's, the shell's, the stand-in's) nor anywhere under
#                      /state but sealed.
# Uses from rehearse.sh: $root $data $app $project $owner $here, health, rehearsal_compose,
# tenant_render, and the override written by signed_override (vault_override_service).

# The stand-in's values: made here, never printed. A typed key of the vault's shape.
vault_token=$(cat /proc/sys/kernel/random/uuid)
vault_secret_id=$(cat /proc/sys/kernel/random/uuid)
vault_key_b64=$(head -c 32 /dev/urandom | base64 -w0)
vault_typed="qonto-rehearsal-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
# The stand-in's certificate, the rehearsal's own: the reader speaks HTTPS only (C on #209), and
# the workbench trusts this one certificate alone, through NODE_EXTRA_CA_CERTS.
# Made once the rehearsal's root exists (signed_override calls it).
vault_tls_make() {
  vault_tls=$root/vault-tls
  mkdir -p "$vault_tls"
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=fakesm -addext subjectAltName=DNS:fakesm \
    -keyout "$vault_tls/key.pem" -out "$vault_tls/cert.pem" >/dev/null 2>&1 || return 1
  chmod 644 "$vault_tls/key.pem" "$vault_tls/cert.pem"
}

# The stand-in's service, for the override (2-space indent, under `services:`).
vault_override_service() {
  cat <<YML
  fakesm:
    image: node:22-bookworm-slim
    command: ["node", "/opt/rehearsal/fake-secret-manager.mjs"]
    environment:
      FAKE_SM_TOKEN: "$vault_token"
      FAKE_SM_SECRET_ID: "$vault_secret_id"
      FAKE_SM_KEY_B64: "$vault_key_b64"
      FAKE_SM_CERT: /opt/tls/cert.pem
      FAKE_SM_KEY: /opt/tls/key.pem
    volumes: ["$here:/opt/rehearsal:ro", "$vault_tls:/opt/tls:ro"]
YML
}

# What the workbench said since its start: the shell's log, the previous one, and its stderr.
vault_said() {
  { docker exec $project-workbench sh -c 'cat "$DSH_MNDT_WEB_LOG.1" "$DSH_MNDT_WEB_LOG" 2>/dev/null'; docker logs $project-workbench 2>&1; } 2>/dev/null
}
# vault_wait_said <pattern> [tries]: wait for a line of the workbench's log.
vault_wait_said() {
  # grep reads all (never -q under pipefail: SIGPIPE fails the pipe although the line was found; grants-checks.sh).
  for _ in $(seq 1 "${2:-60}"); do vault_said | grep -a -- "$1" >/dev/null && return 0; sleep 2; done
  return 1
}
# vault_api <method> <path> [body]: through the gateway, as the owner; prints « status body ».
vault_api() {
  local out code
  out=$(mktemp "$root/vault-XXXX")
  code=$(curl -s -m 30 -o "$out" -w '%{http_code}' -X "$1" -H "x-forwarded-email: $owner" -H 'content-type: application/json' \
    ${3:+--data-binary "$3"} "http://127.0.0.1:18080/mndt-api$2")
  printf '%s %s' "$code" "$(cat "$out")"; rm -f "$out"
}
# The owner's Qonto row, as « state usable ».
vault_row() {
  vault_api GET /me/connections | cut -d' ' -f2- | jq -r '.connections[]? | select(.connector == "qonto") | "\(.state) \(.usable)"' 2>/dev/null
}
# vault_row_is <« state usable »> [tries]: wait until the owner's Qonto row reads so.
vault_row_is() {
  for _ in $(seq 1 "${2:-30}"); do [ "$(vault_row)" = "$1" ] && return 0; sleep 2; done
  return 1
}
# The workbench restarted, and answering again.
vault_restart() {
  docker restart $project-workbench >/dev/null && health 80
}

# Under each connector's Landlock grants (its script as the workbench renders it, its
# command replaced by reading the files): the reader and the vault refused to every one.
vault_connectors_check() {
  local line verdict="" ok=1 count=0 server script witness
  witness=$(docker exec $project-workbench sh -c 'test -r /run/secrets/mndt-vault-reader && ls /state/vault/*/qonto.json >/dev/null 2>&1 && echo readable')
  while IFS=$'\t' read -r server script; do
    [ -z "$server" ] && continue
    count=$((count + 1))
    line=$(docker exec $project-workbench sh -c "$script" 2>&1 | tr '\n' ' ')
    verdict="$verdict $server: ${line% };"
    [[ $line == *"refused /run/secrets/mndt-vault-reader"*"refused /state/vault"* ]] && [[ $line != *"read "* ]] || ok=0
  done < <(python3 - "$data/home/profiles/web/cordis.patch.yml" <<'PY'
import sys, yaml
probe = "sh -c 'for f in /run/secrets/mndt-vault-reader /state/vault; do if cat \"$f\" >/dev/null 2>&1 || ls \"$f\"/* >/dev/null 2>&1; then echo \"read $f\"; else echo \"refused $f\"; fi; done'"
for block in yaml.safe_load(open(sys.argv[1])) or []:
    for row in block.get('insert') or []:
        config = row.get('config') or {}
        script = (config.get('args') or ['', ''])[1]
        marker = 'exec "$L" "$@" -- '
        if marker not in script: continue
        print(config.get('serverName', '?') + '\t' + script[:script.index(marker) + len(marker)] + probe)
PY
)
  if [ "$witness" = readable ] && [ "$ok" = 1 ] && [ "$count" -ge 2 ]; then
    echo "OK  vault-connectors  the workbench reads the reader and the vault; under each of the $count connectors' Landlock grants both are refused:$verdict"
  else
    echo "KO  vault-connectors  workbench « ${witness:-not readable} », $count connector(s):$verdict"
    return 1
  fi
}

vault_checks() {
  local ko=0 rows compose said put row channel posted text refused newkey leaks where
  # 1. Without the reader's file: the eleventh's behaviour.
  rows=$(vault_api GET /me/connections | cut -d' ' -f2- | jq -r '[.connections[]?.usable] | unique | join(",")' 2>/dev/null)
  if ! grep -q 'vault-reader\|MNDT_VAULT_READER_FILE\|MNDT_PERSONAL_CONNECTIONS' "$app/docker-compose.yml" \
     && vault_said | grep -a 'no vault reader (MNDT_VAULT_READER_FILE): the personal connections are off' >/dev/null && [ "$rows" = false ]; then
    echo "OK  vault-off  no reader's file: nothing of the vault in the compose, « the personal connections are off » said, every row usable: false"
  else
    echo "KO  vault-off  compose mentions: $(grep -c 'vault-reader\|MNDT_VAULT_READER_FILE' "$app/docker-compose.yml"); said: $(vault_said | grep -ac 'personal connections are off'); rows usable: « $rows »"; ko=1
  fi

  # 2. The reader's file put by hand (mode 600), the tenant rendered again: mounted in the workbench alone.
  ( umask 077 && printf 'SCW_SECRET_KEY=%s\nMNDT_VAULT_SECRET_ID=%s\nMNDT_VAULT_REGION=fr-par\n' \
      "$vault_token" "$vault_secret_id" > "$root/etc/mndt/datanalysis/vault-reader.env" )
  tenant_render > "$root/vault-tenant.log" 2>&1 || { echo "KO  vault-mounted  create-tenant.sh refused the reader: $(tail -2 "$root/vault-tenant.log" | tr '\n' ' ')"; return 1; }
  # Readable by the containers as at step 1, but never the reader (600), home/ nor the vault.
  find "$root" \( -path "$data/home" -o -path "$data/vault" -o -path "$root/etc/mndt/datanalysis/vault-reader.env" \) -prune -o -exec chmod a+rX {} + 2>/dev/null
  rehearsal_compose
  compose=$(python3 - "$root/compose.yml" <<'PY'
import sys, yaml
services = yaml.safe_load(open(sys.argv[1]))["services"]
work = services["workbench"]
env = work.get("environment", {})
mounted = [v for v in work.get("volumes", []) if "vault-reader" in v]
others = [n for n, s in services.items() if n != "workbench" and any("vault-reader" in v for v in s.get("volumes", []) or [])]
print(env.get("MNDT_VAULT_READER_FILE"), env.get("MNDT_PERSONAL_CONNECTIONS"), len(mounted), mounted[0].endswith(":/run/secrets/mndt-vault-reader:ro") if mounted else False, len(others))
PY
)
  node "$here/up-run.mjs" "$root/compose.yml" "$root/compose.override.yml" $project > "$root/vault-up.log" 2>&1 || { echo "KO  vault-mounted  up-run.mjs failed: $(tail -2 "$root/vault-up.log" | tr '\n' ' ')"; return 1; }
  health 80 || { echo "KO  vault-mounted  the workbench does not answer after its recreation"; return 1; }
  local inside; inside=$(docker exec $project-workbench sh -c 'stat -c "%a %u" /run/secrets/mndt-vault-reader; echo "$MNDT_VAULT_READER_FILE"' 2>/dev/null | paste -sd' ')
  if [ "$compose" = "/run/secrets/mndt-vault-reader 0 1 True 0" ] && [ "$inside" = "600 $(id -u) /run/secrets/mndt-vault-reader" ]; then
    echo "OK  vault-mounted  the reader read-only in the workbench alone (mode 600), MNDT_VAULT_READER_FILE set, MNDT_PERSONAL_CONNECTIONS 0"
  else
    echo "KO  vault-mounted  compose « $compose », inside « $inside »"; ko=1
  fi

  # 3. The key read from the stand-in.
  if vault_wait_said 'vault key loaded (version 1)' 60; then
    echo "OK  vault-loaded  « vault key loaded (version 1) » from the stand-in for Secret Manager"
  else
    echo "KO  vault-loaded  said: $(vault_said | grep -a 'mndt: .*vault' | tail -2 | tr '\n' ';')"; ko=1
  fi

  # 4. A key typed, sealed on disk, read back.
  put=$(vault_api POST /me/connections/qonto/key "{\"key\":\"$vault_typed\"}")
  vault_row_is 'connected true' 10; row=$(vault_row)
  where=$(docker exec $project-workbench sh -c 'for f in /state/vault/*/qonto.json; do stat -c "%a" "$(dirname "$f")"; stat -c "%a" "$f"; done; grep -rlF "$1" /state/vault | wc -l' sh "$vault_typed" 2>/dev/null | paste -sd' ')
  if [ "${put%% *}" = 204 ] && [ "$row" = "connected true" ] && [ "$where" = "700 600 0" ]; then
    echo "OK  vault-connect  POST …/qonto/key 204, read back « connected », usable; sealed in /state/vault (folder 700, file 600, never in clear)"
  else
    echo "KO  vault-connect  POST ${put%% *}, row « $row », on disk « $where »"; ko=1
  fi

  # 5. The same key pasted in a thread: kept masked.
  channel=$(vault_api POST /channels '{"name":"coffre","members":[]}' | cut -d' ' -f2- | jq -r '.channel.id // empty' 2>/dev/null)
  posted=$(vault_api POST "/channels/$channel/messages" "{\"text\":\"la cle qonto $vault_typed merci\"}")
  text=$(printf '%s' "${posted#* }" | jq -r '.message.text // empty' 2>/dev/null)
  if [ "${posted%% *}" = 201 ] && [ "$text" = 'la cle qonto [clé masquée] merci' ]; then
    echo "OK  vault-masked  pasted in a thread, the key is kept masked: « $text »"
  else
    echo "KO  vault-masked  POST ${posted%% *} on « ${channel:-no channel} », kept « $(printf '%s' "$text" | sed "s/$vault_typed/<the key>/g") »"; ko=1
  fi

  # 6. The stand-in down, the workbench restarted: nothing to open with, every gesture 503.
  docker stop $project-fakesm >/dev/null
  vault_restart || { echo "KO  vault-down-503  the workbench does not answer after its restart"; ko=1; }
  vault_wait_said 'vault key unavailable (unreachable)' 60
  said=$(vault_said | grep -ac 'vault key unavailable (unreachable): no personal connection is usable')
  vault_row_is 'connected false' 30; row=$(vault_row)
  refused=$(vault_api POST "/channels/$channel/messages" '{"text":"un texte gardé dans le composeur"}')
  newkey=$(vault_api POST /me/connections/qonto/key "{\"key\":\"$vault_typed-2\"}")
  if [ "$said" -ge 1 ] && [ "$row" = "connected false" ] && [ "${refused%% *}" = 503 ] && [ "$(printf '%s' "${refused#* }" | jq -r .code)" = vault-unavailable ] \
     && [[ ${refused#* } != *composeur* ]] && [ "${newkey%% *}" = 503 ] && [ "$(printf '%s' "${newkey#* }" | jq -r .code)" = vault-unavailable ]; then
    echo "OK  vault-down-503  stand-in stopped: « unavailable (unreachable) » said, the row connected but unusable, a message 503 vault-unavailable (text not echoed), a new key 503"
  else
    echo "KO  vault-down-503  said $said, row « $row », message « ${refused:0:120} », new key « ${newkey%% *} »"; ko=1
  fi

  # 7. The stand-in back: the same sealed file opens again.
  docker start $project-fakesm >/dev/null
  vault_restart || echo "the workbench does not answer after its restart"
  vault_row_is 'connected true' 45; row=$(vault_row)
  if [ "$row" = "connected true" ]; then
    echo "OK  vault-back  the stand-in back: the key read again, the same file opens (« connected », usable)"
  else
    echo "KO  vault-back  row « $row »; said: $(vault_said | grep -a 'mndt: .*vault' | tail -1)"; ko=1
  fi

  vault_connectors_check || ko=1

  # 7 bis. The reader's file on the host, measured (C on #209, N3): the workbench mounts the
  # file alone, so what it sees after a `rm`, then after a replacement by `mv`, before and
  # after a restart, is said as measured. The stack is left as it was: the file back, the key read.
  local reader_host="$root/etc/mndt/datanalysis/vault-reader.env" seen_rm seen_rm_restart started_rm seen_mv seen_mv_restart seen_live seen_live_restart
  local in_box='if test -r /run/secrets/mndt-vault-reader; then grep -c "^# rotated" /run/secrets/mndt-vault-reader || true; else echo absent; fi'
  cp -p "$reader_host" "$root/vault-reader.keep"
  rm -f "$reader_host"
  seen_rm=$(docker exec $project-workbench sh -c "$in_box" 2>&1 | tail -1)
  docker restart $project-workbench >/dev/null 2>&1
  sleep 3
  started_rm=$(docker inspect -f '{{.State.Running}}' $project-workbench 2>/dev/null)
  seen_rm_restart=$(docker exec $project-workbench sh -c "$in_box" 2>&1 | tail -1)
  # A missing bind source may have been made a folder by Docker: taken away before the file comes back.
  [ -d "$reader_host" ] && rmdir "$reader_host" 2>/dev/null
  ( umask 077 && { cat "$root/vault-reader.keep"; echo '# rotated'; } > "$root/vault-reader.next" ) && mv -f "$root/vault-reader.next" "$reader_host"
  [ "$started_rm" = true ] || docker start $project-workbench >/dev/null 2>&1
  seen_mv=$(docker exec $project-workbench sh -c "$in_box" 2>&1 | tail -1)
  vault_restart >/dev/null 2>&1
  seen_mv_restart=$(docker exec $project-workbench sh -c "$in_box" 2>&1 | tail -1)
  vault_row_is 'connected true' 45
  # A rotation on a healthy stack: a new file put by `mv` while the workbench runs (one more
  # « # rotated » line), read without a restart, then after `docker restart`.
  ( umask 077 && { cat "$reader_host"; echo '# rotated'; } > "$root/vault-reader.next" ) && mv -f "$root/vault-reader.next" "$reader_host"
  seen_live=$(docker exec $project-workbench sh -c "$in_box" 2>&1 | tail -1)
  vault_restart >/dev/null 2>&1
  seen_live_restart=$(docker exec $project-workbench sh -c "$in_box" 2>&1 | tail -1)
  vault_row_is 'connected true' 45; row=$(vault_row)
  rm -f "$root/vault-reader.keep"
  echo "    measured: rm on the host -> the running workbench reads « $seen_rm » « # rotated » line(s) (0: still the old file); docker restart -> running « $started_rm », reads « $seen_rm_restart »; the file put back, the workbench started anew reads « $seen_mv », after a restart « $seen_mv_restart »"
  echo "    measured on a healthy stack: mv of a new file (2 « # rotated » lines) -> the running workbench reads « $seen_live », after docker restart « $seen_live_restart »"
  if [ "$row" = "connected true" ]; then
    echo "OK  vault-file-measured  rm: the running one reads « $seen_rm », a restart: running « $started_rm »; mv while running: « $seen_live » (old 1, new 2), after a restart « $seen_live_restart »; the stack back, the key read"
  else
    echo "KO  vault-file-measured  the stack did not come back: row « $row »"; ko=1
  fi

  # 8. No key in any log, nor in clear under /state.
  leaks=$( { vault_said; docker logs $project-fakesm 2>&1; docker logs $project-gateway 2>&1; } | grep -acF -e "$vault_typed" -e "$vault_key_b64" -e "$vault_token" )
  where=$(docker exec $project-workbench sh -c 'grep -rlaF -e "$1" -e "$2" -e "$3" /state /run/mndt-launch 2>/dev/null | wc -l' sh "$vault_typed" "$vault_key_b64" "$vault_token" 2>/dev/null)
  if [ "$leaks" = 0 ] && [ "$where" = 0 ]; then
    echo "OK  vault-no-key-logs  neither the typed key, the vault's key nor the reader's token in the workbench's, shell's, gateway's or stand-in's logs, nor in clear under /state or /run/mndt-launch"
  else
    echo "KO  vault-no-key-logs  $leaks log line(s), $where file(s) under /state or /run/mndt-launch carry one"; ko=1
  fi
  return $ko
}
