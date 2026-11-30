#!/bin/sh
# Fills pkg/ for the iroh-wasi example page:
#   pkg/iroh-echo/  the iroh-echo component transpiled by jco (JSPI)
#   pkg/shim/       @bytecodealliance/preview2-shim dist (browser modules)
#   pkg/wasi/       webview-sockets' wasi:sockets + wasi:io modules (../../wasi)
#
#   ./build.sh <iroh-echo.wasm (wasm32-wasip2 component)>
# jco and preview2-shim are installed locally here (npm install) on first use.
set -e
cd "$(dirname "$0")"
wasm=$(realpath "$1")
[ -d node_modules/@bytecodealliance/jco ] || npm install --no-save --silent @bytecodealliance/jco@1.42.0 @bytecodealliance/preview2-shim@0.32.0
rm -rf pkg && mkdir -p pkg/wasi
npx --no-install jco transpile "$wasm" -o pkg/iroh-echo --name iroh-echo --no-typescript -q \
  --async-mode jspi \
  --async-imports 'wasi:io/poll#poll' 'wasi:io/poll#[method]pollable.block' \
  --async-exports 'wasi:cli/run#run'
cp -r node_modules/@bytecodealliance/preview2-shim/dist pkg/shim
cp ../../wasi/*.js pkg/wasi/
ls -la pkg/iroh-echo
