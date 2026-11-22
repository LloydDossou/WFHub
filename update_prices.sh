#!/usr/bin/env sh
DIR="$(cd "$(dirname "$0")" && pwd)"
DATA_DIR="${WFHUB_DATA_DIR:-$DIR/data}"
DEST="$DATA_DIR/prices.json"
PYTHON="${WFHUB_PYTHON:-$DIR/python/bin/python3}"
[ -x "$PYTHON" ] || PYTHON=/usr/bin/python3
mkdir -p "$DATA_DIR" || exit 1

echo "Baixando prices.json..."
TMP="$(mktemp)"
HTTP=$(curl -sS -o "$TMP" -w "%{http_code}" \
    --connect-timeout 15 --max-time 90 \
    -H "User-Agent: Mozilla/5.0" -H "Accept: application/json" \
    "https://api.warframestat.us/wfinfo/prices/" 2>/dev/null)

if [ "$HTTP" != "200" ] || [ ! -s "$TMP" ]; then
    rm -f "$TMP"
    echo "Erro: upstream retornou HTTP $HTTP (arquivo destino preservado)." >&2
    exit 1
fi

# Valida que e um array nao-vazio (nao um error-JSON 503).
FILTERED="$(mktemp "$DATA_DIR/.prices.XXXXXX")"
if "$PYTHON" "$DIR/scripts/data/validate_json.py" "$TMP" array "$FILTERED" 2>/dev/null; then
    mv "$FILTERED" "$DEST" || { rm -f "$TMP" "$FILTERED"; exit 1; }
    rm -f "$TMP"
    echo "prices.json atualizado em $DEST"
else
    rm -f "$TMP" "$FILTERED"
    echo "Erro: resposta nao parece um prices.json valido (arquivo destino preservado)." >&2
    exit 1
fi
