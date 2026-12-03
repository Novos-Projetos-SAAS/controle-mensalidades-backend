#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${BACKUP_DATABASE_URL:?Banco sintético obrigatório}"
: "${RESTORE_DATABASE_URL:?Banco descartável obrigatório}"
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
if bash scripts/backup/restore-encrypted-local.sh "$work/orbe.dump.age"; then echo 'Banco não vazio aceito.' >&2; exit 1; fi
echo 'Backup, integridade, restauração e proteção de destino aprovados.'
