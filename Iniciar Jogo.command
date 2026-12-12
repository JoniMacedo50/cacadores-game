#!/bin/bash
cd "$(dirname "$0")"
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js nao encontrado. Instale em https://nodejs.org e abra este arquivo de novo."
  read -n 1 -s -r -p "Aperte uma tecla para fechar..."
  exit 1
fi
(sleep 2; open "http://localhost:3000") &
node servidor.js
