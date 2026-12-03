#!/usr/bin/env bash
# Deliberately restores ONLY into a new empty disposable database on loopback.
# For disaster recovery into a remote cluster, use the documented supervised procedure.
set -euo pipefail
umask 077
: "${RESTORE_AGE_IDENTITY_FILE:?Informe o arquivo local da identidade age}"
: "${RESTORE_DATABASE_URL:?Informe URL de banco descartável local}"
[[ ${RESTORE_CONFIRM:-} == 'RESTORE-EMPTY-LOCAL' ]] || { echo 'Confirmação ausente.' >&2; exit 1; }
[[ $# == 1 && "$1" == *.dump.age ]] || { echo 'Uso: restore-encrypted-local.sh arquivo.dump.age' >&2; exit 1; }
archive=$1
# No query parameters (they could override host/database). Never restore over live data.
[[ "$RESTORE_DATABASE_URL" =~ ^postgres(ql)?://[^/@?]+@127\.0\.0\.1:[0-9]+/orbe_restore_[A-Za-z0-9_]+$ ]] || { echo 'Somente banco local orbe_restore_*.' >&2; exit 1; }
[[ -f "$RESTORE_AGE_IDENTITY_FILE" && -f "$archive" && -f "$archive.sha256" ]]
(
  cd "$(dirname "$archive")"
  name=$(basename "$archive")
  expected=$(awk 'NR == 1 { print $1 }' "$name.sha256")
  [[ "$expected" =~ ^[a-f0-9]{64}$ ]]
  actual=$(sha256sum "$name" | awk '{print $1}')
  [[ "$expected" == "$actual" ]]
)
# A newer pg_restore can emit SQL unavailable on an older PostgreSQL target.
version=$(psql "$RESTORE_DATABASE_URL" -XAt -v ON_ERROR_STOP=1 -c 'SHOW server_version_num')
[[ "$version" =~ ^[0-9]+$ && "$version" -ge 180000 ]] || { echo 'Destino deve ser PostgreSQL 18 ou superior.' >&2; exit 1; }
# Require no user-created relations, schemas, routines, types or extensions.
empty=$(psql "$RESTORE_DATABASE_URL" -XAt -v ON_ERROR_STOP=1 -c "SELECT NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%') AND NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema','public') AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp%') AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') AND NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public') AND NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql')")
[[ "$empty" == t ]] || { echo 'Banco não está vazio; restauração bloqueada.' >&2; exit 1; }
# Authenticate all encrypted content before starting a transaction. Plaintext remains in pipes.
age -d -i "$RESTORE_AGE_IDENTITY_FILE" "$archive" >/dev/null
age -d -i "$RESTORE_AGE_IDENTITY_FILE" "$archive" | pg_restore --dbname="$RESTORE_DATABASE_URL" --no-owner --no-acl --exit-on-error --single-transaction
echo 'Restauração local concluída. Valide dados, permissões e aplicação.'
