#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${R2_ACCOUNT_ID:?Configure conta R2}"
: "${R2_BUCKET:?Configure bucket privado}"
: "${AWS_ACCESS_KEY_ID:?Configure credencial restrita ao bucket}"
: "${AWS_SECRET_ACCESS_KEY:?Configure credencial restrita ao bucket}"
[[ "$R2_ACCOUNT_ID" =~ ^[a-f0-9]{32}$ && "$R2_BUCKET" =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]]
[[ $# == 2 && "$1" == *.dump.age && "$2" =~ ^[0-9]{4}/[0-9]{2}/[A-Za-z0-9_.-]+\.dump\.age$ ]]
archive=$1
prefix="s3://$R2_BUCKET/orbe/postgres/$2"
endpoint="https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com"
export AWS_DEFAULT_REGION=auto AWS_EC2_METADATA_DISABLED=true AWS_PAGER=""
# Unique key per GitHub run/attempt; no overwrite/delete or public ACL operation.
for file in "$archive" "$archive.sha256"; do [[ -s "$file" ]]; done
aws --endpoint-url "$endpoint" s3 cp --no-progress --only-show-errors "$archive" "$prefix"
aws --endpoint-url "$endpoint" s3 cp --no-progress --only-show-errors "$archive.sha256" "$prefix.sha256"
# Read back the actual bytes before signaling success (encrypted content only).
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
aws --endpoint-url "$endpoint" s3 cp --no-progress --only-show-errors "$prefix" "$temp/backup"
aws --endpoint-url "$endpoint" s3 cp --no-progress --only-show-errors "$prefix.sha256" "$temp/checksum"
cmp -s "$archive" "$temp/backup"
cmp -s "$archive.sha256" "$temp/checksum"
echo 'Backup cifrado publicado e verificado no R2.'
