#!/usr/bin/env bash
# install-server.sh — cài/cập nhật eagle-view-share-store trên server (chạy bằng root).
# Gọi bởi scripts/deploy.mjs: bundle đã được scp vào $1; STDIN dòng 1 = TOKEN (không qua argv),
# dòng 2 = NOTIFY_URL (URL Worker để báo manifest đổi; trống = không báo).
# Idempotent; chỉ restart khi code/unit/env đổi (hoặc FORCE_RESTART=1). In JSON health ở cuối.
set -euo pipefail

SRC="${1:?usage: install-server.sh <bundle-dir>}"
APP=/opt/eagle-view-share-store
UNIT=/etc/systemd/system/eagle-view-share-store.service
ENVF=/etc/eagle-view-share-store.env
TS_IP="$(ip -4 -o addr show tailscale0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -1)"

IFS= read -r TOKEN
IFS= read -r NOTIFY_URL || true
if [ "${#TOKEN}" -lt 24 ]; then echo "install: TOKEN thiếu/ngắn" >&2; exit 1; fi
command -v node >/dev/null || { echo "install: thiếu node" >&2; exit 1; }
[ -n "$TS_IP" ] || { echo "install: không thấy IP tailscale0" >&2; exit 1; }

id eagle-view-share >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin eagle-view-share

changed=0
sum() { find "$1" -type f -print0 2>/dev/null | sort -z | xargs -0 sha256sum 2>/dev/null | sha256sum | cut -d' ' -f1; }
if [ "$(sum "$SRC/app")" != "$(sum "$APP")" ]; then
  rm -rf "$APP.prev"; [ -d "$APP" ] && mv "$APP" "$APP.prev"
  mkdir -p "$APP"; cp -r "$SRC/app/." "$APP/"; chown -R root:root "$APP"; chmod -R u=rwX,go=rX "$APP"
  changed=1
fi
if ! cmp -s "$SRC/eagle-view-share-store.service" "$UNIT"; then
  install -m 644 "$SRC/eagle-view-share-store.service" "$UNIT"; systemctl daemon-reload; changed=1
fi
NEWENV="$(printf 'TOKEN=%s\nHOSTS=127.0.0.1,%s\nNOTIFY_URL=%s\n' "$TOKEN" "$TS_IP" "$NOTIFY_URL")"
# giữ các dòng tuỳ chọn khác (vd MIN_FREE_BYTES)
EXTRA="$( [ -f "$ENVF" ] && grep -vE '^(TOKEN|HOSTS|NOTIFY_URL)=' "$ENVF" || true)"
[ -n "$EXTRA" ] && NEWENV="$NEWENV"$'\n'"$EXTRA"
if [ ! -f "$ENVF" ] || [ "$(cat "$ENVF")" != "$NEWENV" ]; then
  umask 077; printf '%s\n' "$NEWENV" > "$ENVF"; chmod 600 "$ENVF"; chown root:root "$ENVF"; changed=1
fi

systemctl enable eagle-view-share-store.service >/dev/null 2>&1
if [ "$changed" = 1 ] || [ "${FORCE_RESTART:-0}" = 1 ] || ! systemctl is-active --quiet eagle-view-share-store; then
  systemctl restart eagle-view-share-store.service
fi

for i in $(seq 1 20); do
  if out="$(curl -fsS -m 3 -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8791/health 2>/dev/null)"; then
    ts="$(curl -fsS -m 3 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "http://$TS_IP:8791/health" 2>/dev/null || echo fail)"
    echo "{\"ok\":true,\"changed\":$changed,\"tailscale\":\"$TS_IP:8791 → $ts\",\"health\":$out}"
    exit 0
  fi
  sleep 1
done
journalctl -u eagle-view-share-store -n 30 --no-pager >&2
echo "install: health check thất bại" >&2
exit 1
