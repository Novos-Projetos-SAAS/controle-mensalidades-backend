#!/usr/bin/env bash
# No plaintext dump on disk. Requires PostgreSQL client 18, age and sha256sum.
set -euo pipefail
umask 077
: "${BACKUP_DATABASE_URL:?Configure the authorized direct PostgreSQL URL}"
: "${BACKUP_AGE_RECIPIENT:?Configure an age X25519 public recipient}"
if [[ ! "$BACKUP_AGE_RECIPIENT" =~ ^age1[0-9a-z]{58}$ ]]; then
  echo 'Destinatário público age inválido.' >&2; exit 1
fi
if [[ $# != 1 || "$1" != *.dump.age ]]; then
  echo 'Uso: backup-encrypted.sh arquivo.dump.age' >&2; exit 1
fi
dest=$1
[[ ! -e "$dest" && ! -e "$dest.sha256" ]] || { echo 'Arquivo já existe.' >&2; exit 1; }
tmp=$(mktemp "${dest}.partial.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
# pg_dump uses a consistent snapshot. Owner/ACL restoration is a separate controlled task.
# Do not print provider errors (which may contain connection metadata).
if ! pg_dump --dbname="$BACKUP_DATABASE_URL" --format=custom --no-owner --no-acl 2>/dev/null | age -r "$BACKUP_AGE_RECIPIENT" -o "$tmp"; then
  echo 'Falha no dump ou na criptografia; nenhum backup publicado.' >&2; exit 1
fi
[[ -s "$tmp" ]]
mv -- "$tmp" "$dest"
(cd "$(dirname "$dest")" && sha256sum "$(basename "$dest")" > "$(basename "$dest").sha256")
echo 'Backup cifrado e checksum gerados.'
