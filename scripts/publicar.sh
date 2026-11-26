#!/usr/bin/env bash
# Publica o commit atual no servidor: constrói e testa numa pasta nova, faz backup do banco, troca o link
# /srv/ligar/atual e reinicia o serviço; se ele não responder, volta para a versão anterior.
# Reiniciar derruba o atendimento em memória (todo SDR clica em Continuar): publique fora do horário.
set -euo pipefail
cd "$(dirname "$0")/.."

sha=$(git rev-parse --short HEAD)
nome="$(date +%Y%m%d-%H%M%S)-$sha"

REMOTO='set -euo pipefail
raiz=/srv/ligar
novo=$raiz/builds/'$nome'
mkdir -p "$novo"
cd "$novo"
tar -xf - --no-same-owner
echo "== dependências"
npm ci --no-audit --no-fund >/tmp/ligar-publicar-npm.log 2>&1 || { tail -30 /tmp/ligar-publicar-npm.log; exit 1; }
echo "== tipos"
npm run typecheck
echo "== testes"
( set -a; . /etc/ligar/teste.env; set +a; npm test ) >/tmp/ligar-publicar-test.log 2>&1 || { tail -60 /tmp/ligar-publicar-test.log; exit 1; }
tail -6 /tmp/ligar-publicar-test.log
echo "== build"
npm run build >/tmp/ligar-publicar-build.log 2>&1 || { tail -40 /tmp/ligar-publicar-build.log; exit 1; }
anterior=
if [ -L $raiz/atual ]; then anterior=$(readlink -f $raiz/atual); fi
if [ -n "$anterior" ]; then echo "== backup"; bash "$novo/deploy/backup.sh"; fi
trocar() { ln -sfn "$1" $raiz/atual.novo && mv -Tf $raiz/atual.novo $raiz/atual; }
no_ar() {
  for i in $(seq 1 20); do
    [ "$(curl -s -m 2 -o /dev/null -w "%{http_code}" http://172.18.0.1:3020/api/eu || true)" = "401" ] && return 0
    sleep 1
  done
  return 1
}
trocar "$novo"
systemctl restart ligar
if ! no_ar; then
  echo "FALHOU: o serviço não respondeu." >&2
  journalctl -u ligar -n 30 --no-pager >&2
  if [ -n "$anterior" ]; then trocar "$anterior"; systemctl restart ligar; no_ar && echo "versão anterior no ar" >&2; fi
  exit 1
fi
# mantém as 5 versões mais novas
ls -1dt $raiz/builds/*/ | tail -n +6 | xargs -r rm -rf --
echo "publicado: $(readlink -f $raiz/atual)"'

git -c core.autocrlf=false archive --format=tar HEAD | ssh "${SERVIDOR:?defina SERVIDOR com o alias ssh do servidor}" "$REMOTO"
