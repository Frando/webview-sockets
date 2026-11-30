#!/bin/sh
# Fills pkg/ for the iroh-wasi example page:
#   pkg/iroh-echo/  the iroh-echo component transpiled by jco (JSPI), index.html
#   pkg/iroh-echo-p3/ the same for wasm32-wasip3, p3.html (optional)
#   pkg/shim/       @bytecodealliance/preview2-shim dist (browser modules)
#   pkg/shim3/      @bytecodealliance/preview3-shim dist
#   pkg/wasi/       webview-sockets' wasi:sockets + wasi:io modules (../../wasi)
#
#   ./build.sh <iroh-echo.wasm (wasm32-wasip2)> [<iroh-echo.wasm (wasm32-wasip3)>]
# OPT=1: run binaryen's wasm-opt -O3 on the core modules (about a minute each).
# jco and preview2-shim are installed locally here (npm install) on first use.
set -e
cd "$(dirname "$0")"
wasm=$(realpath "$1")
wasm3=${2:+$(realpath "$2")}
[ -d node_modules/@bytecodealliance/jco ] || npm install --no-save --silent @bytecodealliance/jco@1.42.0 @bytecodealliance/preview2-shim@0.32.0 @bytecodealliance/preview3-shim@0.15.0
rm -rf pkg && mkdir -p pkg/wasi
npx --no-install jco transpile "$wasm" -o pkg/iroh-echo --name iroh-echo --no-typescript -q \
  --async-mode jspi \
  --async-imports 'wasi:io/poll#poll' 'wasi:io/poll#[method]pollable.block' \
  --async-exports 'wasi:cli/run#run'
if [ -n "$wasm3" ]; then
  npx --no-install jco transpile "$wasm3" -o pkg/iroh-echo-p3 --name iroh-echo --no-typescript -q \
    --async-mode jspi \
    --async-imports 'wasi:sockets/types#[method]udp-socket.bind' \
    --async-exports 'wasi:cli/run#run'
fi
if [ -n "$OPT" ]; then
  for core in pkg/iroh-echo*/iroh-echo.core.wasm; do wasm-opt -all -O3 "$core" -o "$core"; done
fi
cp -r node_modules/@bytecodealliance/preview2-shim/dist pkg/shim
cp -r node_modules/@bytecodealliance/preview3-shim/dist pkg/shim3
cp ../../wasi/*.js pkg/wasi/
ls -la pkg/iroh-echo*/*.wasm
