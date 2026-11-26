#!/usr/bin/env bash
# Envia a árvore local para o servidor e roda o vitest lá.
# Uso: bash scripts/testar.sh [filtro-vitest ...]
# IMPORTANTE: ao adicionar/atualizar dependência, regenere o package-lock.json NO SERVIDOR
# (cd /srv/ligar/dev && npm install) e copie de volta (scp $SERVIDOR:/srv/ligar/dev/package-lock.json .)
# e commite. Aqui só se usa `npm ci`, que nunca reescreve o lock.
set -o pipefail
cd "$(dirname "$0")/.." || exit 1

DEV=/srv/ligar/dev
# Argumentos do vitest, escapados para o shell remoto.
ARGS=""
for a in "$@"; do ARGS="$ARGS $(printf '%q' "$a")"; done

# Script remoto: lê o tar do stdin (o resto do stdin é o tar, então o script vai por -c).
REMOTO='set -e
mkdir -p '$DEV'
cd '$DEV'
find . -mindepth 1 -maxdepth 1 ! -name node_modules ! -name .pkghash -exec rm -rf {} +
tar -xf -
novo=$(cat package.json package-lock.json 2>/dev/null | sha256sum | cut -d" " -f1)
velho=$(cat .pkghash 2>/dev/null || true)
if [ "$novo" != "$velho" ] || [ ! -d node_modules ]; then
  if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
  echo "$novo" > .pkghash
fi
set -a
. /etc/ligar/teste.env
set +a
set +e
if ! npx tsc -p tsconfig.tests.json; then echo "Typecheck falhou; vitest não executado." >&2; exit 1; fi
npx vitest run'"$ARGS"'
exit $?'

tar -cf - --exclude=node_modules --exclude=dist --exclude=.git --exclude=.superpowers . \
  | ssh "${SERVIDOR:?defina SERVIDOR com o alias ssh do servidor}" "$REMOTO"
exit $?
