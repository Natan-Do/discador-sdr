#!/usr/bin/env bash
# Backup diário do banco do discador (14 dias).
set -euo pipefail
umask 077
destino=/srv/ligar/backups
mkdir -p "$destino"
arquivo="$destino/ligar-$(date +%F-%H%M).sql.gz"
docker exec ligar-postgres pg_dump -U postgres -d ligar | gzip > "$arquivo.parcial"
mv "$arquivo.parcial" "$arquivo"
find "$destino" -name 'ligar-*.sql.gz' -mtime +14 -delete
echo "$arquivo"
