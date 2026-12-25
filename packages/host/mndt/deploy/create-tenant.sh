#!/usr/bin/env bash
# Create or refresh one tenant of the team workbench (agentic Slack, lot 1).
#
#   create-tenant.sh <slug> <domain> --owner <email> [options]
#   create-tenant.sh datanalysis equipe.datanalysis.re --owner duke@datanalysis.re
#
# Derived from install-front.sh, with nothing of one deployment left in it.
# Every path, name and host of the tenant comes from its slug and its domain:
#   /opt/mndt/<slug>          the compose file and the gateway (APP)
#   /etc/mndt/<slug>          oauth2.cfg and its two secrets (CONF)
#   /data/mndt/<slug>/live    the state, the model environment, the tools (DATA)
# The script is idempotent: an existing secret, state or model.env is kept.
# It never writes an LLM key nor an Entra secret value it was not given: the
# model environment is created empty (mode 600) with the names to fill in.
#
# Options:
#   --owner <email>            the tenant owner (required)
#   --email-domains <d1,d2>    domains allowed to sign in (default: the domain's parent)
#   --entra-tenant <id>        Entra directory (default: DATANALYSIS's)
#   --client-id <id>           Entra application id (default: read from --client-conf)
#   --client-secret-file <f>   Entra client secret, copied once (default: /etc/oauth2-proxy/client_secret)
#   --client-conf <f>          an oauth2-proxy config to read client_id from (default: /etc/oauth2-proxy/governance.cfg)
#   --traefik-network <name>   the docker network Traefik watches (default: traefik)
#   --trusted-proxy <cidr>     where Traefik connects from (default: 172.16.0.0/12)
#   --org-name <name>          the organisation the team screen names (default: the slug in capitals)
#   --env <prod|preprod>       the environment the team screen shows, when declared
#   --image <image>            the workbench image (default: mndt-workbench:local)
#   --machines-image <image>   the machine service's image (default: mndt-machines:local, build-machines.sh)
#   --pc-image <image>         a member's computer's image (default: mndt-pc:local, build-machines.sh)
#   --egress-deny <a,b/n>      the instance's public address, and any more addresses or
#                              ranges the computers never reach (default: the public
#                              address from the host's Scaleway metadata; without
#                              either, nothing is rendered)
#   --enforce-personal-connections
#                              a turn leaves out a catalog connector its actor has
#                              not connected (MNDT_PERSONAL_CONNECTIONS=1); only with
#                              the vault's reader below, and only once each
#                              connector's launcher takes its actor's key
#   --no-docker                render and install the files, start nothing
# The members' personal connections (« Mes connecteurs ») are on when
# /etc/mndt/<slug>/vault-reader.env exists (root, mode 600: SCW_SECRET_KEY,
# MNDT_VAULT_SECRET_ID, MNDT_VAULT_REGION=fr-par), put there by hand: it is
# mounted read-only in the workbench alone. Without it, they stay off.
# Environment: MNDT_ROOT prefixes every absolute path (tests render into a temporary root).
set -euo pipefail

usage() { sed -n '2,43p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-1}"; }

[ $# -ge 2 ] || usage
slug=$1; domain=$2; shift 2
[[ $slug =~ ^[a-z0-9][a-z0-9-]{1,31}$ ]] || { echo "the slug is lower case, digits and dashes: $slug" >&2; exit 1; }
# Its computers are named mndt-<slug>-pc-… and their networks mndt-<slug>-pcnet-…:
# a slug holding « -pc » would make one space's names a prefix of another's.
[[ $slug != *-pc* ]] || { echo "the slug must not contain « -pc » (its computers' names would read as another space's): $slug" >&2; exit 1; }
[[ $domain =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || { echo "not a domain: $domain" >&2; exit 1; }

owner=''; email_domains=''; entra_tenant='5ed9c3e0-522a-46fa-978a-dd6bc245d710'
client_id=''; client_secret_file=/etc/oauth2-proxy/client_secret; client_conf=/etc/oauth2-proxy/governance.cfg
traefik_network=traefik; trusted_proxy=172.16.0.0/12; image=mndt-workbench:local; docker=1
org_name=''; env_name=''; enforce_personal=0
machines_image=mndt-machines:local; pc_image=mndt-pc:local; egress_extra=''
# The memory base's image: the production one, pinned by digest.
memory_image=pgvector/pgvector:pg17@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd
while [ $# -gt 0 ]; do
  case $1 in
    --owner) owner=$2; shift 2 ;;
    --email-domains) email_domains=$2; shift 2 ;;
    --entra-tenant) entra_tenant=$2; shift 2 ;;
    --client-id) client_id=$2; shift 2 ;;
    --client-secret-file) client_secret_file=$2; shift 2 ;;
    --client-conf) client_conf=$2; shift 2 ;;
    --traefik-network) traefik_network=$2; shift 2 ;;
    --trusted-proxy) trusted_proxy=$2; shift 2 ;;
    --image) image=$2; shift 2 ;;
    --machines-image) machines_image=$2; shift 2 ;;
    --pc-image) pc_image=$2; shift 2 ;;
    --egress-deny) egress_extra=$2; shift 2 ;;
    --org-name) org_name=$2; shift 2 ;;
    --env) env_name=$2; shift 2 ;;
    --enforce-personal-connections) enforce_personal=1; shift ;;
    --no-docker) docker=0; shift ;;
    -h|--help) usage 0 ;;
    *) echo "unknown option: $1" >&2; usage ;;
  esac
done
[[ $owner =~ ^[^@[:space:]]+@[^@[:space:]]+$ ]] || { echo "--owner <email> is required" >&2; exit 1; }
# Plain ASCII only: the gateway and the API never take another spelling for the owner.
LC_ALL=C; [[ $owner =~ ^[!-~]+$ ]] || { echo "--owner must be a plain ASCII e-mail address" >&2; exit 1; }; unset LC_ALL
[ -n "$email_domains" ] || email_domains=${domain#*.}
# Rendered into the compose (the members service's domains): lower-case domains, commas between.
[[ $email_domains =~ ^[a-z0-9.-]+(,[a-z0-9.-]+)*$ ]] || { echo "--email-domains: lower-case domains separated by commas: $email_domains" >&2; exit 1; }
[ -n "$org_name" ] || org_name=$(printf '%s' "$slug" | tr '[:lower:]' '[:upper:]')
# Rendered by sed into a Compose file: a sed or Compose special character would
# corrupt it (& repeats the match, $ interpolates), a control character breaks the line.
if [ ${#org_name} -gt 60 ] || [[ $org_name == *[\|\"\\\&\$\`]* ]] || [[ $org_name == *[[:cntrl:]]* ]]; then
  echo "--org-name: 60 characters at most, without | \" \\ & \$ \` or control characters" >&2; exit 1
fi
[ -z "$env_name" ] || [[ $env_name =~ ^(prod|preprod)$ ]] || { echo "--env is prod or preprod: $env_name" >&2; exit 1; }
for name in "$image" "$machines_image" "$pc_image"; do
  [[ $name =~ ^[a-z0-9][a-z0-9._/:@-]{0,254}$ ]] || { echo "not an image name: $name" >&2; exit 1; }
done

root=${MNDT_ROOT:-}
here=$(cd "$(dirname "$0")" && pwd)
app="/opt/mndt/$slug"; conf="/etc/mndt/$slug"; data="/data/mndt/$slug/live"
# The role table: the members service's folder, beside the state and never under
# it (the workbench mounts it read-only; it writes /state).
members="/data/mndt/$slug/members"
# The members service's key: outside $conf, which the sign-on proxy mounts whole (and the
# proxy runs as the service's uid); only the gateway and the members service mount it.
members_key="/etc/mndt-members/$slug/members_key"
# The memory base's data: beside the state, never under it (the workbench mounts the state).
memory_data="/data/mndt/$slug/memory-db"
# The memory's daily backups (memory-backup): outside /state and outside the base's own folder.
memory_backups="/data/mndt/$slug/memory-backups"
# Root, checked before anything is written: the secrets and the sign-in list
# must belong to the proxy (65532), or it stops at its next start. Only a test
# root (MNDT_ROOT) may be rendered unprivileged. A test switch left in a root
# shell never applies (render-authenticated-emails.py ignores it for root too).
unset MNDT_EMAILS_UNPRIVILEGED
if [ -z "$root" ] && [ "$(id -u)" != 0 ]; then
  echo "refused: run create-tenant.sh as root; nothing was written" >&2; exit 1
fi

# The vault of the members' personal connections: its reader's file, put by hand
# (never written here), mounted read-only in the workbench alone when it exists.
# Checked before anything is written: a file others may read would be refused by
# the workbench anyway (« exposed »), so it is refused here, said plainly.
vault_reader="$root$conf/vault-reader.env"
vault=0
if [ -e "$vault_reader" ] || [ -L "$vault_reader" ]; then
  if [ -L "$vault_reader" ] || [ ! -f "$vault_reader" ]; then
    echo "refused: $conf/vault-reader.env is not a plain file; nothing was written" >&2; exit 1
  fi
  if [ $(( 0$(stat -c %a "$vault_reader") & 077 )) != 0 ]; then
    echo "refused: $conf/vault-reader.env is readable beyond its owner (chmod 600 it); nothing was written" >&2; exit 1
  fi
  # The API's origin is Scaleway's, fixed: a reader that names one (a rehearsal's, copied) is refused here,
  # before anything is written, as the workbench would refuse it (C on #209). Its name only is read.
  # grep reads the whole file (never -q in a pipe: under pipefail, an early exit makes tr fail with 141
  # and the refusal is skipped; C on the integration).
  if tr -d '\r' < "$vault_reader" | grep -E '^[[:space:]]*(export[[:space:]]+)?MNDT_VAULT_API[[:space:]]*([=:#]|$)' >/dev/null; then
    echo "refused: $conf/vault-reader.env names MNDT_VAULT_API, which is never read from it (the origin is Scaleway's); remove that line; nothing was written" >&2; exit 1
  fi
  # Owned by who renders the tenant (root, in production): a file another account wrote could be changed behind it.
  if [ "$(stat -c %u "$vault_reader")" != "$(id -u)" ]; then
    if [ "$(id -u)" = 0 ]; then
      echo "refused: $conf/vault-reader.env is not owned by root (chown root:root it); nothing was written" >&2; exit 1
    fi
    echo "refused: $conf/vault-reader.env is not owned by $(id -un), who runs this (chown it); nothing was written" >&2; exit 1
  fi
  vault=1
fi
# The vault was mounted and its reader's file is gone: said before anything is written,
# since a member holding a connection then cannot post (503 vault-unavailable).
vault_lost=0
if [ "$vault" = 0 ] && [ -f "$root$app/docker-compose.yml" ] && grep -q 'mndt-vault-reader' "$root$app/docker-compose.yml"; then
  vault_lost=1
fi
if [ "$enforce_personal" = 1 ] && [ "$vault" = 0 ]; then
  echo "refused: --enforce-personal-connections needs $conf/vault-reader.env; nothing was written" >&2; exit 1
fi

# model.env reaches the workbench's environment whole (env_file): never a variable that would
# point the vault's reader elsewhere or weaken TLS (C on #209). Named when refused, never its value.
if [ -f "$root$data/model.env" ]; then
  for name in MNDT_REHEARSAL MNDT_VAULT_REHEARSAL_API NODE_EXTRA_CA_CERTS NODE_OPTIONS NODE_TLS_REJECT_UNAUTHORIZED; do
    # Every form Compose's env_file reads: NAME=…, NAME: …, NAME alone (taken from the host), after
    # `export`, spaces or tabs, a trailing comment (NAME # …), CRLF line ends included; never a comment
    # line (#NAME=) nor NAME_X.
    if tr -d '\r' < "$root$data/model.env" | grep -E "^[[:space:]]*(export[[:space:]]+)?$name[[:space:]]*([=:#]|\$)" >/dev/null; then
      echo "refused: $data/model.env sets $name, which the workbench may not take from it (a rehearsal's or Node's own setting); remove that line; nothing was written" >&2; exit 1
    fi
  done
fi

# The space's models by role (roles.json), checked before anything is written, as
# the workbench will read it: the tenant's own when it has one, else the default,
# naming only the routes its model.env configures. Beside the price grid and the
# model environment it will find (the tenant's own, or the shipped ones).
kept_or() { if [ -f "$root$data/$1" ]; then echo "$root$data/$1"; else echo "$2"; fi; }
roles_prices=$(kept_or prices.json "$here/llm/prices.json"); roles_env=$(kept_or model.env "$here/llm/llm.env.example")
roles_default=''
if [ -f "$root$data/roles.json" ]; then
  python3 "$here/llm/check-roles.py" "$root$data/roles.json" "$roles_prices" "$roles_env" || { echo "nothing was written" >&2; exit 1; }
else
  roles_default=$(mktemp)
  python3 "$here/llm/check-roles.py" --default "$here/llm/roles.json" "$roles_prices" "$roles_env" > "$roles_default" \
    || { rm -f "$roles_default"; echo "nothing was written" >&2; exit 1; }
  grep -q vllm-qwen "$roles_default" || echo "  no VLLM_QWEN_MODEL in model.env: the volume roles keep their agent's model (once it is set, remove $data/roles.json and run this again)"
fi

# What the computers never reach, beyond every private, local and metadata
# address the egress proxy refuses by itself, named here all the same: this
# instance's public address (NATed at Scaleway, so absent from `hostname -I`:
# read from the host's metadata, or given by --egress-deny; without it nothing
# is rendered), its interfaces' addresses, the H100 (the agents' model server),
# the link-local and shared ranges, the IPv6 local ranges, and Docker's default
# address pools (a compose network's subnet is drawn from them at `up`, after
# this script). Each item an address or a range; the proxy refuses to start on
# anything else.
public_ip=''
if [ -z "$egress_extra" ]; then
  # A test root (MNDT_ROOT) reads its metadata from a file it may plant
  # ($root/run/scaleway-metadata); without one, the documentation address
  # stands in, said. The instance always asks its metadata, and refuses.
  test_root=${MNDT_ROOT:-}
  if [ -n "$test_root" ]; then metadata="file://$test_root/run/scaleway-metadata"; else metadata=http://169.254.42.42/conf; fi
  public_ip=$( { curl -s -m 3 "$metadata" 2>/dev/null || true; } | sed -n 's/^PUBLIC_IP_ADDRESS=//p' | head -1 | tr -d "'\"[:space:]")
  stand_in=0
  if [ -n "$test_root" ] && [ ! -e "$test_root/run/scaleway-metadata" ]; then
    public_ip=203.0.113.1; stand_in=1; echo "  test root: the instance's public address stands as 203.0.113.1 (no $test_root/run/scaleway-metadata)"
  fi
  # A public address only: a private, loopback, shared (CGNAT) or link-local
  # one would read as the instance's and leave its real address reachable.
  if [ "$stand_in" = 0 ] && ! python3 -c 'import ipaddress, sys
a = ipaddress.ip_address(sys.argv[1])
sys.exit(0 if a.version == 4 and a.is_global and not a.is_private and a not in ipaddress.ip_network("100.64.0.0/10") else 1)' "$public_ip" 2>/dev/null; then
    echo "refused: this instance's public address is unknown or not public (« $public_ip » from $metadata); give it with --egress-deny <address>; nothing was written" >&2
    exit 1
  fi
fi
egress_deny=$( { printf '%s\n' "$egress_extra" "$public_ip" | tr ',' '\n'; hostname -I 2>/dev/null | tr ' ' '\n'
  printf '%s\n' 51.159.151.86 169.254.0.0/16 100.64.0.0/10 fc00::/7 fe80::/10 ::1 172.16.0.0/12 192.168.0.0/16 10.0.0.0/8; } \
  | sed 's/[[:space:]]//g' | grep -v '^$' | awk '!seen[$0]++' | paste -sd, -)
if [[ ! $egress_deny =~ ^[0-9a-fA-F.:/,]+$ ]]; then echo "--egress-deny: addresses or ranges only, separated by commas: $egress_extra" >&2; exit 1; fi

# The options of the previous run, said when they differ, before writing: a rerun
# without --org-name, --env or --image would otherwise apply the defaults in silence.
options_file="$root$app/.create-tenant.options"
options_now=$(printf 'owner=%s\nemail-domains=%s\nentra-tenant=%s\nclient-id=%s\ntraefik-network=%s\ntrusted-proxy=%s\nimage=%s\norg-name=%s\nenv=%s\nmachines-image=%s\npc-image=%s\negress-deny=%s\nenforce-personal-connections=%s\n' \
  "$owner" "$email_domains" "$entra_tenant" "${client_id:-(from $client_conf)}" "$traefik_network" "$trusted_proxy" "$image" "$org_name" "$env_name" \
  "$machines_image" "$pc_image" "$egress_extra" "$enforce_personal")
if [ -f "$options_file" ]; then
  while IFS='=' read -r name before; do
    now=$(printf '%s\n' "$options_now" | sed -n "s/^$name=//p")
    [ "$now" = "$before" ] || echo "  option --$name differs from the previous run: was « $before », now « $now »"
  done < "$options_file"
fi

# Secrets first: nothing is rendered for a tenant that could not sign in.
if [ -z "$client_id" ]; then
  [ -f "$root$client_conf" ] || { echo "no --client-id and no $client_conf to read it from" >&2; exit 1; }
  client_id=$(grep -E '^client_id' "$root$client_conf" | head -1 | cut -d'"' -f2)
fi
[ -n "$client_id" ] || { echo "no client_id found" >&2; exit 1; }
# The role table's refusals, before anything is written (no key, no folder): its
# move from the state is decided here, done further down (table_action).
moved_mark="/data/mndt/$slug/members-moved"
if [ -L "$root$members/grants.json" ]; then
  echo "refused: $members/grants.json is a symbolic link; nothing was written" >&2; exit 1
fi
if [ -e "$root$moved_mark" ] && { [ -e "$root$data/grants.json" ] || [ -L "$root$data/grants.json" ]; }; then
  # After a way back to an older version (DEPLOYMENT.md), which reads live/grants.json:
  # which table holds is never chosen in silence.
  echo "refused: $data/grants.json is there although the table moved to $members ($moved_mark), as after a way back to an older version." >&2
  echo "  If roles changed since (the older version wrote $data/grants.json): cp $data/grants.json $members/grants.json && chmod 600 $members/grants.json && chown 65532:65532 $members/grants.json" >&2
  echo "  Then, in every case: mv $data/grants.json $data/grants.json.moved-to-members, and run this script again. Nothing was written." >&2
  echo "  The connections of people removed while the older version ran are not erased (it keeps no ledger): once up, remove them again from Réglages > Membres (« Retirer de nouveau »), which records the removal and erases them." >&2
  exit 1
fi
if [ -f "$root$members/grants.json" ]; then
  table_action=keep
elif [ -e "$root$moved_mark" ]; then
  echo "refused: the role table $members/grants.json is missing, after its move ($moved_mark): restore it from a backup (backup-state.sh keeps grants-*.json); nothing was written" >&2; exit 1
elif [ -e "$root$data/grants.json" ] || [ -L "$root$data/grants.json" ]; then
  if [ -L "$root$data/grants.json" ] || [ ! -f "$root$data/grants.json" ]; then
    echo "refused: $data/grants.json is not a regular file (a symbolic link?); nothing was written" >&2; exit 1
  fi
  if ! python3 -c 'import json,sys; t=json.load(open(sys.argv[1])); assert isinstance(t, dict) and isinstance(t.get("grants"), list)' "$root$data/grants.json" 2>/dev/null; then
    echo "refused: $data/grants.json is not a role table (JSON with a « grants » list); nothing was written" >&2; exit 1
  fi
  table_action=move
else
  table_action=fresh
fi
# The Docker socket's group: the guard runs as nobody in that group, never root.
docker_gid=$(stat -c %g "${MNDT_DOCKER_SOCKET:-/var/run/docker.sock}" 2>/dev/null || true)
if [[ ! $docker_gid =~ ^[0-9]+$ ]] || [ "$docker_gid" = 0 ]; then
  if [ -n "$root" ]; then docker_gid=999; else echo "refused: the Docker socket's group is unknown or root ($docker_gid): the guard would run with root's group; nothing was written" >&2; exit 1; fi
fi
if [ ! -f "$root$conf/client_secret" ] && [ ! -f "$root$client_secret_file" ]; then
  echo "missing the Entra client secret $client_secret_file; nothing was written" >&2; exit 1
fi
mkdir -p "$root$conf" "$root$app" "$root$data"/{home,tools,mcp-auth,connectors,users,actor}
chmod 755 "$root$conf"
if [ ! -f "$root$conf/client_secret" ]; then
  [ -f "$root$client_secret_file" ] || { echo "missing the Entra client secret $client_secret_file" >&2; exit 1; }
  cp "$root$client_secret_file" "$root$conf/client_secret"
fi
[ -f "$root$conf/cookie_secret" ] || openssl rand 32 > "$root$conf/cookie_secret"
# The gateway's secret: with it alone the API believes the identity header the
# gateway relays. Outside /state (an agent's sandbox reads /state), mounted
# read-only in the gateway and the workbench only; kept across reruns.
[ -f "$root$conf/gateway_secret" ] || openssl rand -hex 32 > "$root$conf/gateway_secret"
chmod 400 "$root$conf/gateway_secret"
# The machine service's token: the API and the sidecar only, read-only, outside
# /state; never in a computer (each draws its agents' own), kept across reruns.
[ -f "$root$conf/machines_token" ] || ( umask 077 && openssl rand -hex 32 > "$root$conf/machines_token" )
chmod 400 "$root$conf/machines_token"
# The memory base's three passwords: its superuser's (the base alone), its owner's
# (memory-migrate alone, never the workbench) and its application's (the workbench).
# Outside /state, kept across reruns: the base takes them at its first start only.
for secret in memory_super memory_owner memory_app memory_backup; do
  [ -f "$root$conf/$secret" ] || ( umask 077 && openssl rand -hex 32 > "$root$conf/$secret" )
  # Once given to the base's uid (below, or by a rehearsal), only root changes its mode.
  if [ -O "$root$conf/$secret" ] || [ "$(id -u)" = 0 ]; then chmod 400 "$root$conf/$secret"; fi
done
# Read by the base's postgres (999) at its first start and by memory-migrate (999); root reads the application's in the workbench.
if [ "$(id -u)" = 0 ]; then chown 999:999 "$root$conf/memory_super" "$root$conf/memory_owner" "$root$conf/memory_app" "$root$conf/memory_backup"; fi
mkdir -p "$root$memory_data" "$root$memory_backups"
# Written by memory-backup (999); kept MNDT_MEMORY_BACKUP_DAYS days (model.env; 1 to 30, default 7).
if [ "$(id -u)" = 0 ]; then chown 999:999 "$root$memory_backups" && chmod 700 "$root$memory_backups"; fi
# model.env may not exist yet (a first run writes it below): nothing set, 7 days.
backup_days=$( { sed -n 's/^MNDT_MEMORY_BACKUP_DAYS=\([0-9]*\)$/\1/p' "$root$data/model.env" 2>/dev/null || true; } | tail -1)
case ${backup_days:-x} in ''|x|*[!0-9]*) backup_days=7 ;; esac
if [ "$backup_days" -lt 1 ] || [ "$backup_days" -gt 30 ]; then backup_days=7; fi
# The members service's key, shared with the gateway alone (never the workbench):
# with it a role change is believed. Kept across reruns; read by the service (65532).
mkdir -p "$root$(dirname "$members_key")" && chmod 700 "$root$(dirname "$members_key")"
# A key a previous version left in $conf (read by the proxy) is never reused: a new one is made, the old one removed.
rm -f "$root$conf/members_key"
[ -f "$root$members_key" ] || ( umask 077 && openssl rand -hex 32 > "$root$members_key" )
chmod 400 "$root$members_key"
if [ "$(id -u)" = 0 ]; then chown 65532:65532 "$root$members_key"; fi
# The sign-on proxy's signing key: oauth2-proxy signs each request it relays
# (GAP-Signature), and the gateway serves nothing else. One value, two files:
# the gateway reads the key, the proxy its env file; neither is in the compose.
if [ ! -f "$root$conf/proxy_signature_key" ]; then
  openssl rand -hex 32 > "$root$conf/proxy_signature_key"
  rm -f "$root$conf/proxy_signature.env"
fi
if [ ! -f "$root$conf/proxy_signature.env" ]; then
  printf 'OAUTH2_PROXY_SIGNATURE_KEY=sha256:%s\n' "$(cat "$root$conf/proxy_signature_key")" > "$root$conf/proxy_signature.env"
fi
chmod 400 "$root$conf/proxy_signature_key" "$root$conf/proxy_signature.env"
chmod 400 "$root$conf/client_secret" "$root$conf/cookie_secret"
# The proxy runs as 65532; only root can hand the secrets over.
if [ "$(id -u)" = 0 ]; then chown 65532:65532 "$root$conf/client_secret" "$root$conf/cookie_secret"; fi

# Fingerprints of the code the containers mount from disk (gateway/server.mjs,
# workbench-entrypoint.sh): written into the compose so that `up -d` recreates a
# container whose code changed, even when its image and settings did not.
fingerprint() { sha256sum "$1" | cut -c1-16; }
gateway_code=$(fingerprint "$here/gateway/server.mjs")
egress_code=$(fingerprint "$here/sandbox/egress-proxy.mjs")
# Everything this script puts in the tools folder, which the workbench runs from
# disk: the entrypoint and the connector tools. One aggregated fingerprint.
# facts-mcp.mjs is among them: it used to reach the folder only through an old
# tools archive, so an update never refreshed it.
tools=(approvals-mcp.mjs mcp-proxy.mjs office365-mcp.mjs facts-mcp.mjs)
# Copied too, but not in the fingerprint: the operator's check
# (check-connectors.sh runs it inside the workbench), which the workbench never
# runs itself. A change to it must not recreate the workbench; left stale, it
# would ignore an option it does not know (« --discover ») and print a success.
checks=(mcp-check.mjs)
tools_code=$( { for tool in "${tools[@]}"; do cat "$here/connectors/$tool"; done; cat "$here/machine-mcp.mjs" "$here/workbench-entrypoint.sh"; } | sha256sum | cut -c1-16)
render_with_proxy() { render "$1" | sed -e "s|__PROXY_CONF__|$proxy_conf|g" | vault_lines; }
# The lines of the vault's reader (marked « #__VAULT__ »): kept, their mark dropped,
# when the reader's file exists; otherwise not rendered at all, as before it.
vault_lines() {
  if [ "$vault" = 1 ]; then sed -e 's| #__VAULT__$||' -e "s|__PERSONAL_CONNECTIONS__|$enforce_personal|g"; else sed -e '/#__VAULT__$/d'; fi
}
render() {
  sed -e "s|__SLUG__|$slug|g" -e "s|__DOMAIN__|$domain|g" -e "s|__OWNER__|$owner|g" \
      -e "s|__APP__|$app|g" -e "s|__CONF__|$conf|g" -e "s|__DATA__|$data|g" -e "s|__MEMBERS__|$members|g" -e "s|__MEMBERS_KEY__|$members_key|g" -e "s|__EMAIL_DOMAINS__|$email_domains|g" \
      -e "s|__TRAEFIK_NETWORK__|$traefik_network|g" -e "s|__TRUSTED_PROXY__|$trusted_proxy|g" \
      -e "s|__IMAGE__|$image|g" -e "s|__ENTRA_TENANT__|$entra_tenant|g" \
      -e "s|__CLIENT_ID__|$client_id|g" \
      -e "s|__ORG_NAME__|$org_name|g" -e "s|__ENV__|$env_name|g" -e "s|__GATEWAY_CODE__|$gateway_code|g" -e "s|__TOOLS_CODE__|$tools_code|g" \
      -e "s|__MACHINES_IMAGE__|$machines_image|g" -e "s|__PC_IMAGE__|$pc_image|g" \
      -e "s|__MEMORY_IMAGE__|$memory_image|g" -e "s|__MEMORY_DATA__|$memory_data|g" -e "s|__MEMORY_BACKUPS__|$memory_backups|g" -e "s|__MEMORY_BACKUP_DAYS__|$backup_days|g" \
      -e "s|__EGRESS_DENY__|$egress_deny|g" -e "s|__EGRESS_CODE__|$egress_code|g" -e "s|__DOCKER_GID__|$docker_gid|g" "$1"
}
# The tenant's role table, in the members service's folder: the owner first; the
# team is added from the page (Réglages > Membres), the members service writing
# the table and the sign-in list together. An older tenant's table (in the state)
# is moved there once: a regular file, valid JSON with a grants list, copied and
# checked byte for byte; then the old file is renamed (grants.json.moved-to-members)
# and never read again, and a mark says the move is done. With the mark, a missing
# table is never made again nor taken from the state: this script stops and says so.
mkdir -p "$root$data" "$root$members" "$root$conf/signin"
case $table_action in
  keep) [ -f "$root$moved_mark" ] || date -u +%FT%TZ > "$root$moved_mark" ;;
  move)
    ( umask 077 && cp "$root$data/grants.json" "$root$members/.grants.json.new" ) \
      && cmp -s "$root$data/grants.json" "$root$members/.grants.json.new" \
      && mv "$root$members/.grants.json.new" "$root$members/grants.json" \
      || { rm -f "$root$members/.grants.json.new"; echo "refused: $data/grants.json could not be copied to $members; the proxy and the compose are unchanged" >&2; exit 1; }
    mv "$root$data/grants.json" "$root$data/grants.json.moved-to-members"
    date -u +%FT%TZ > "$root$moved_mark"
    echo "  the role table moved: $data/grants.json -> $members/grants.json (the old file renamed grants.json.moved-to-members, never read again)" ;;
  fresh)
    ( umask 077 && printf '{\n  "grants": [\n    { "subject": "%s", "role": "owner" }\n  ]\n}\n' "$owner" > "$root$members/grants.json" )
    date -u +%FT%TZ > "$root$moved_mark" ;;
esac
chmod 600 "$root$members/grants.json"; chmod 700 "$root$members"; chmod 755 "$root$conf/signin"
# The members service (65532, the proxy's user) writes both; the workbench (root) reads the table.
if [ "$(id -u)" = 0 ]; then chown 65532:65532 "$root$members" "$root$members/grants.json" "$root$conf/signin"; fi
mkdir -p "$root$app/gateway"
# Every file a container reads, replaced atomically (shared/install-file.sh): the
# gateway runs server.mjs, and a partial file at its restart would make it fall
# in a loop.
f="$here/shared/install-file.sh"; [ -f "$f" ] || { echo "missing $f" >&2; exit 1; }
. "$f"
install_file "$here/gateway/server.mjs" "$root$app/gateway/server.mjs" || exit 1
# The memory base's role script, run at its first start only.
mkdir -p "$root$app/memory/initdb"
install_file "$here/memory/initdb/10-roles.sh" "$root$app/memory/initdb/10-roles.sh" || exit 1
chmod 755 "$root$app/memory/initdb/10-roles.sh"
install_file "$here/memory/backup.sh" "$root$app/memory/backup.sh" || exit 1
chmod 755 "$root$app/memory/backup.sh"
# The connector machinery of the adapters lane, at this tenant's paths: the
# renderer and the catalog beside the gateway, the tools the workbench runs in
# its tools folder (code, refreshed on each run; no secret among them).
for file in connectors/render-connectors.py connectors/catalog.json patchfile.py; do
  install_file "$here/$file" "$root$app/gateway/$(basename "$file")" || exit 1
done
# Each one replaced atomically, as above (shared/install-file.sh): an MCP server
# started meanwhile, or a check-connectors.sh running, never reads a
# half-written file. A failure leaves no .tmp behind and stops the script.
for tool in "${tools[@]}" "${checks[@]}"; do
  install_file "$here/connectors/$tool" "$root$data/tools/$tool" || exit 1
done
# The compose runs the workbench through /opt/mndt-tools/workbench-entrypoint.sh,
# and /opt/mndt-tools is this tools folder: without it the workbench never starts.
install_file "$here/workbench-entrypoint.sh" "$root$data/tools/workbench-entrypoint.sh" || exit 1
# The machine connector (« Mon ordinateur », the catalog's `machine`): in the
# tools folder with the others, in the tools' fingerprint.
install_file "$here/machine-mcp.mjs" "$root$data/tools/machine-mcp.mjs" || exit 1
# The egress proxy's code, mounted read-only by its container (fingerprinted above).
mkdir -p "$root$app/egress"
install_file "$here/sandbox/egress-proxy.mjs" "$root$app/egress/egress-proxy.mjs" || exit 1
# The sites the agents' computer may open: the owner's file, written here once,
# empty, then never touched. Mounted read-only by the workbench and the egress proxy.
mkdir -p "$root$conf/machine-sites"; chmod 755 "$root$conf/machine-sites"
sites="$root$conf/machine-sites/sites.txt"
if [ ! -e "$sites" ] && [ ! -L "$sites" ]; then
  cat > "$sites" <<'SITES' || exit 1
# Sites que l'Ordinateur des agents peut ouvrir. Vide : aucun.
# Une ligne par site, en minuscules, sans https:// ni chemin :
#   exemple.fr      ce site exactement (www.exemple.fr est un autre site)
#   *.exemple.fr    exemple.fr et tous ses sous-domaines
# Jamais un suffixe partage par plusieurs proprietaires (*.co.uk, *.github.io) : il ouvrirait
# aussi les sites de n'importe qui. Rien ne le refuse ici, c'est a vous de l'eviter.
SITES
fi
chmod 644 "$sites"
# The members' folders: each handed to its computer's uid by the sidecar.
chmod 711 "$root$data/users"
mkdir -p "$root$data/home/profiles/web"

# The team tenant's defaults, in the home patch (DSH_HOME=/state/home), between
# markers of their own: the LLM routes block of render-llm-routes.py keeps its
# markers and every other row. A rerun replaces this block, never duplicates it.
# Validated by lane B on the assembled dsh web: a patch row's config never
# reaches a browser plugin, only `disabled` and the server half of `locale` act.
# `preference` is the home's language, shared by the whole tenant.
patch="$root$data/home/cordis.patch.yml"
begin='# >>> tenant d equipe (create-tenant.sh)'
end='# <<< tenant d equipe (create-tenant.sh)'
# Written through the shared guard (patchfile.py): the file may hold the `[]`
# dsh writes at first start, the interface's rows, `!!js`; a file or a result
# that does not parse is refused and nothing is written.
python3 "$here/patchfile.py" "$patch" --begin "$begin" --end "$end" <<'YAML' || exit 1
# Interface en francais, sans Plugins ni Automation.
- id: locale
  config:
    preference: fr
- id: ui-plugin-manager
  disabled: true
- id: ui-schedule
  disabled: true
# Ni avis Preview Notice DeepSeek Harness (sa version tenue pour lue), ni invite
# Get started a saisir une cle DeepSeek : les modeles sont configures cote serveur.
# La version suit WELCOME_NOTICE_VERSION (ui-settings-models/src/onboarding-copy.ts).
- id: ui-settings-general
  config:
    welcomeNoticeVersion: '2026-09-28.1'
- id: ui-settings-models
  config:
    credentialOnboarding: false
# L'espace de travail par defaut, dans le volume : l'image n'a pas de dossier
# Documents (xdg-user-dir), sans quoi la premiere arrivee affiche « Impossible
# de creer l'espace de travail par defaut ». Chemin absolu, sous DSH_HOME.
- id: workspace-controller
  config:
    documentsDirectory: /state/home/documents
YAML

# The model environment, from the adapters lane's one source of names
# (deploy/llm/llm.env.example): the keys stay empty, filled in by hand (mode 600).
if [ ! -f "$root$data/model.env" ]; then
  umask 077
  cp "$here/llm/llm.env.example" "$root$data/model.env"
  chmod 600 "$root$data/model.env"
fi
# The price grid of the agents' models, one source: deploy/llm/prices.json.
if [ ! -f "$root$data/prices.json" ] && [ -f "$here/llm/prices.json" ]; then
  cp "$here/llm/prices.json" "$root$data/prices.json"
fi
[ -f "$root$data/prices.json" ] || echo "  no price grid yet: copy deploy/llm/prices.json to $data/prices.json, or every agent turn is refused"
# The space's models by role, checked above, before anything was written. Kept once written.
if [ -n "$roles_default" ]; then
  mv "$roles_default" "$root$data/roles.json" && chmod 644 "$root$data/roles.json"
fi
[ -f "$root$data/state.json" ] || printf '{\n  "version": 1,\n  "missions": [],\n  "briefs": [],\n  "memories": [],\n  "approvals": [],\n  "events": [],\n  "mandates": []\n}\n' > "$root$data/state.json"

# The proxy's side, LAST, right before `up -d`: who may sign in, its
# configuration and the compose that fingerprints both. Written at the end so
# that a failure of anything above (a patch, a copy) leaves the proxy's files
# as they were, never a new configuration that the running proxy ignores.
# The list from the role table, BEFORE the configuration that names it: a
# refusal (an invalid table, an address outside the domains, the owner missing,
# no root) leaves the previous list and the previous configuration as they were.
# A tenant rendered into a test root (MNDT_ROOT) by an unprivileged user cannot
# hand the list to the proxy's 65532: that run alone writes it without.
if [ -n "$root" ] && [ "$(id -u)" != 0 ]; then export MNDT_EMAILS_UNPRIVILEGED=1; fi
python3 "$here/tenant/render-authenticated-emails.py" "$root$members/grants.json" "$root$conf/signin/authenticated_emails" "$email_domains" --owner "$owner" || exit 1
trap 'rm -f "$root$conf/oauth2.cfg.new"' EXIT
if ! render "$here/tenant/oauth2.cfg.template" > "$root$conf/oauth2.cfg.new" || ! chmod 644 "$root$conf/oauth2.cfg.new" \
   || ! mv -f "$root$conf/oauth2.cfg.new" "$root$conf/oauth2.cfg"; then
  echo "refused: the proxy configuration could not be written; the previous one stays" >&2
  exit 1
fi
# The proxy reads oauth2.cfg once, at start, and watches the list. The
# fingerprint of the configuration alone in the compose makes `up -d` recreate
# it when it changed (as the gateway's code, #53); never for the list, which the
# members service changes at each addition or removal.
proxy_conf=$(sha256sum < "$root$conf/oauth2.cfg" | cut -c1-16)
render_with_proxy "$here/tenant/docker-compose.yml.template" > "$root$app/.docker-compose.yml.new" \
  && mv -f "$root$app/.docker-compose.yml.new" "$root$app/docker-compose.yml" \
  || { rm -f "$root$app/.docker-compose.yml.new"; echo "refused: the compose could not be written; the previous one stays" >&2; exit 1; }
printf '%s\n' "$options_now" > "$options_file"

echo "tenant $slug rendered: https://$domain (owner $owner, sign-in for the addresses of $members/grants.json within $email_domains)"
echo "  the members' computers: $machines_image starts $pc_image under gVisor (build-machines.sh); never reached: $egress_deny"
echo "  register the redirect URI https://$domain/oauth2/callback on the Entra application"
if [ "$vault" = 1 ]; then
  echo "  personal connections on: $conf/vault-reader.env mounted read-only in the workbench (a turn $( [ "$enforce_personal" = 1 ] && echo 'leaves out a connector its actor has not connected' || echo "keeps the space's own account" ))"
elif [ "$vault_lost" = 1 ]; then
  echo "  WARNING personal connections now OFF: $conf/vault-reader.env is gone, the vault is no longer mounted."
  echo "    Every member who holds a connection cannot post until it is back (503 vault-unavailable): put the file back"
  echo "    (root, mode 600) and run this again, or remove their connections (DEPLOYMENT.md, « Coffre »)."
else
  echo "  personal connections off: no $conf/vault-reader.env (root, mode 600) to mount"
fi
echo "  fill in $data/model.env before the first agent turn"
echo "  then, once the stack runs: tenant/seed-team.sh $slug --owner $owner"
echo "  members are added and removed from the page (Réglages > Membres): the members service writes $members/grants.json and the sign-in list"
if [ "$docker" = 1 ]; then
  cd "$root$app"
  docker compose up -d
  docker compose ps
fi
