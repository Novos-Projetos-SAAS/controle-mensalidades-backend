#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${BACKUP_DATABASE_URL:?Banco sintético obrigatório}"
: "${RESTORE_DATABASE_URL:?Banco descartável obrigatório}"
[[ "$BACKUP_DATABASE_URL" =~ ^postgres(ql)?://[^/@?]+@127\.0\.0\.1:[0-9]+/backup_ci$ ]]
[[ "$RESTORE_DATABASE_URL" =~ ^postgres(ql)?://[^/@?]+@127\.0\.0\.1:[0-9]+/orbe_restore_ci$ ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
age-keygen -o "$work/identity" 2>/dev/null
export BACKUP_AGE_RECIPIENT=$(age-keygen -y "$work/identity")
export RESTORE_AGE_IDENTITY_FILE="$work/identity"
export RESTORE_CONFIRM=RESTORE-EMPTY-LOCAL
psql "$BACKUP_DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "CREATE TABLE backup_fixture (id int PRIMARY KEY, marcador text NOT NULL); INSERT INTO backup_fixture VALUES (1, 'dado-sintetico-orbe');"
bash scripts/backup/backup-encrypted.sh "$work/orbe.dump.age"
# An age archive is never a plain PostgreSQL custom dump.
head -c 21 "$work/orbe.dump.age" | grep -q '^age-encryption.org/v1'
cp "$work/orbe.dump.age" "$work/corrupt.dump.age"
cp "$work/orbe.dump.age.sha256" "$work/corrupt.dump.age.sha256"
printf x >> "$work/corrupt.dump.age"
if bash scripts/backup/restore-encrypted-local.sh "$work/corrupt.dump.age"; then echo 'Checksum incorreto aceito.' >&2; exit 1; fi
bash scripts/backup/restore-encrypted-local.sh "$work/orbe.dump.age"
[[ "$(psql "$RESTORE_DATABASE_URL" -XAt -v ON_ERROR_STOP=1 -c 'SELECT marcador FROM backup_fixture WHERE id=1')" == dado-sintetico-orbe ]]
source_migrations=$(psql "$BACKUP_DATABASE_URL" -XAt -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM knex_migrations')
restored_migrations=$(psql "$RESTORE_DATABASE_URL" -XAt -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM knex_migrations')
[[ "$source_migrations" -gt 0 && "$source_migrations" == "$restored_migrations" ]]
[[ "$(psql "$RESTORE_DATABASE_URL" -XAt -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('mensalidades','eventos_webhook','rotinas_http_execucoes','documentos_clinicos')")" == 4 ]]
if bash scripts/backup/restore-encrypted-local.sh "$work/orbe.dump.age"; then echo 'Banco não vazio aceito.' >&2; exit 1; fi
echo 'Backup, integridade, restauração e proteção de destino aprovados.'
