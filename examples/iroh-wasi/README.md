# iroh-wasi example

An iroh endpoint compiled for WASI (`wasm32-wasip2`, or `wasm32-wasip3`),
transpiled with [jco](https://github.com/bytecodealliance/jco), running in a
plain Chrome page. Its UDP sockets are real host sockets: the page's
`wasi:sockets` imports are [`../../wasi/`](../../wasi), which forwards them to
`webviewSockets.udp`, served here by the `test-host` example over its
WebSocket bridge.

The component is `iroh-echo` (a separate prototype, not in this repo):
`iroh-echo dial <id> <ip:port>` connects to a native `iroh-echo serve`,
measures connect time and ping, and echoes some MiB. Relays are off; it
dials the server's direct address.

Needs Chrome 137+ (JSPI). Node 22+ for the scripts.

```sh
./build.sh path/to/wasm32-wasip2/iroh-echo.wasm [path/to/wasm32-wasip3/iroh-echo.wasm]
# headless check (starts the server, the host and Chrome; exit 0 on success):
SERVER="path/to/native/iroh-echo serve" node run.mjs 4
PAGE=p3.html SERVER=... node run.mjs 1           # the wasip3 build
# headed: start server + host, then open the printed URL in Chrome
HEADED=1 SERVER=... node run.mjs 4
```

`TEST_HOST` overrides the host command (default `cargo run -q -p
webview-sockets-host --example test-host --`). Query parameters of the page:
`id`, `addr` (repeatable), `mib`, `pings`, `connects`, `chacha=1`.

Files: `index.html` (wasip2 import map), `p3.html` (wasip3 import map),
`main.js` (args, stdout, runs `wasi:cli/run`), `build.sh` (jco transpile
with `--async-mode jspi`, copies the shims), `run.mjs` (end-to-end).

Not yet: TCP (iroh relays) and name lookup; with relays off the endpoint
needs the server's direct address.
