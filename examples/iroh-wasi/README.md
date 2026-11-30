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
# n0 relays on (needs network); RELAY_ONLY=1: the page gets only id + relay URL
RELAYS=1 RELAY_ONLY=1 SERVER=... node run.mjs 4 "chacha=1&watch=5"
```

The page passes the host's interface addresses to iroh as `--local-ip`
(WASI cannot list interfaces; a socket bound to `::` reports them in
`interfaceAddrs`), so the endpoint publishes its LAN addresses and peers
can dial it directly without a relay. `serve.mjs` checks that the other
way round: the page runs `iroh-echo serve` and a native client dials it
with only the published direct addresses (relays off), then with only id
and relay URL (the direct path must come up):

```sh
CLIENT=path/to/native/iroh-echo node serve.mjs 1
```

`TEST_HOST` overrides the host command (default `cargo run -q -p
webview-sockets-host --example test-host --`). Query parameters of the page:
`id`, `addr` (repeatable), `mib`, `pings`, `connects`, `chacha=1`,
`relay=<url>` (relays on, dial via this relay), `watch=<s>` (report the
relay -> direct switch), `serve=1` (serve instead of dial; `relay=1` for
relays), `localaddrs=0` (no `--local-ip`).

Files: `index.html` (wasip2 import map), `p3.html` (wasip3 import map),
`main.js` (args, stdout, runs `wasi:cli/run`), `build.sh` (jco transpile
with `--async-mode jspi`, copies the shims), `run.mjs` (end-to-end).

TCP (relays) and name lookup go over the host's `/.well-known/webview-sockets/tcp`
route (prototype, WASI 0.2 only; the p3 page still has no TCP). iroh needs
n0-dns-resolver with WASI support (branch `Frando/wasi`), which resolves
A/AAAA with getaddrinfo: DNS over UDP opens a socket per query and hits
the per-tab limit.
