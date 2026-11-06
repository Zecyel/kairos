#!/bin/sh
# 把 web2/ 的静态前端部署到 nginx 的 root（/srv/kairos-web）。
# 只覆盖前端文件，保留 reports/（资产配置 / CUDA 等报告不能删）。
set -eu
SRC="$(cd "$(dirname "$0")/.." && pwd)/web2"
DST=/srv/kairos-web
FILES="index.html app.js style.css sw.js manifest.webmanifest"

for f in $FILES; do
  if [ ! -f "$SRC/$f" ]; then
    echo "missing static file: $SRC/$f" >&2
    exit 1
  fi
done

mkdir -p "$DST"
for f in $FILES; do
  cp "$SRC/$f" "$DST/$f"
done
mkdir -p "$DST/assets"
cp -R "$SRC/assets/." "$DST/assets/"

if [ "$(id -u)" = 0 ]; then
  chown -R www-data:www-data "$DST"
fi
chmod -R a+rX "$DST"

if [ -d "$DST/reports" ]; then
  echo "kept: $DST/reports"
fi
echo "deployed: $SRC -> $DST"
