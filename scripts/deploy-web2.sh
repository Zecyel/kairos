#!/bin/sh
# 把 web2/ 的静态设计样张部署到 nginx 的 root（/srv/kairos-web）。
set -e
SRC="$(cd "$(dirname "$0")/.." && pwd)/web2"
DST=/srv/kairos-web
mkdir -p "$DST"
rm -rf "$DST"/*
cp -r "$SRC"/* "$DST"/
chown -R www-data:www-data "$DST"
chmod -R a+rX "$DST"
echo "deployed: $SRC -> $DST"
