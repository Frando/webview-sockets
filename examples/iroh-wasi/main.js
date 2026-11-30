// Runs the iroh-echo component (pkg/iroh-echo/, or pkg/iroh-echo-p3/ from p3.html) as `iroh-echo dial <id> <addr>`.
// Query parameters: id, addr (ip:port, may repeat), mib, pings, connects,
// chacha=1 (prefer ChaCha20-Poly1305), relay=<url> (relays on, dial via this
// relay URL; addr is optional then), watch=<s> (report relay -> direct upgrade),
// pkg=<dir> (load pkg/<dir>/iroh-echo.js, e.g. a variant build), env=K=V,K=V
// (guest environment variables), serve=1 (run `iroh-echo serve` instead of
// dial; with relay=1 it uses the n0 relays), localaddrs=0 (do not pass the
// host's interface addresses as --local-ip).
// With `id` in the URL it starts at once; the title becomes
// "IROH-WASI PASS <RESULT json>" or "IROH-WASI FAIL <error>" for run-chrome.mjs.
import { _setArgs, _setEnv, _setStdout, _setStderr } from "@bytecodealliance/preview2-shim/cli";

const log = document.getElementById("log");
const form = document.getElementById("form");
const params = new URLSearchParams(location.search);
for (const name of ["id", "addr", "mib"]) if (params.get(name)) form.elements[name].value = params.get(name);

function lineWriter(prefix) {
  const decoder = new TextDecoder();
  let partial = "";
  return {
    write(bytes) {
      partial += decoder.decode(bytes, { stream: true });
      const lines = partial.split("\n");
      partial = lines.pop();
      for (const line of lines) {
        console.log(prefix + line);
        log.textContent += prefix + line + "\n";
        if (line.startsWith("RESULT ")) document.title = `IROH-WASI PASS ${line.slice(7)}`;
      }
    },
    blockingFlush() {},
  };
}
_setStdout(lineWriter(""));
_setStderr(lineWriter("[stderr] "));

// WASI cannot list network interfaces, so iroh in the guest knows no local
// addresses. The host knows them: a socket bound to "::" reports the
// interface addresses (IPv6 and IPv4) in `interfaceAddrs`.
async function localIpArgs() {
  if (params.get("localaddrs") === "0") return [];
  try {
    const sock = await webviewSockets.udp.bind({ localAddress: "::" });
    const ips = [...new Set(sock.interfaceAddrs.map((addr) => addr.address))];
    sock.close();
    return ips.flatMap((ip) => ["--local-ip", ip]);
  } catch (err) {
    console.warn("no interface addresses from the host", err);
    return [];
  }
}

async function run(id, addrs, mib) {
  const args = params.get("serve")
    ? ["iroh-echo", "serve", ...(params.get("relay") ? ["--relays"] : [])]
    : ["iroh-echo", "dial", id, ...addrs, "--mib", String(mib)];
  args.push(...(await localIpArgs()));
  for (const name of ["pings", "connects"]) if (params.get(name)) args.push(`--${name}`, params.get(name));
  if (params.get("chacha")) args.push("--chacha");
  if (params.get("relay") && !params.get("serve")) args.push("--relays", "--relay-url", params.get("relay"));
  if (params.get("watch")) args.push("--watch", params.get("watch"));
  _setArgs(args);
  if (params.get("env")) _setEnv(Object.fromEntries(params.get("env").split(",").map((kv) => kv.split("="))));
  log.textContent += `$ ${args.join(" ")}\n`;
  const t0 = performance.now();
  try {
    const { run } = await import(window.IROH_WASI_COMPONENT ?? `./pkg/${params.get("pkg") ?? "iroh-echo"}/iroh-echo.js`);
    const loaded = `component loaded in ${(performance.now() - t0).toFixed(0)} ms`;
    console.log(loaded);
    log.textContent += `${loaded}\n`;
    await run.run();
  } catch (err) {
    console.error(err);
    log.textContent += `error: ${err}\n${err.stack ?? ""}\n`;
    document.title = `IROH-WASI FAIL ${err}`;
  }
}

form.onsubmit = (event) => {
  event.preventDefault();
  run(form.elements.id.value.trim(), form.elements.addr.value.trim().split(/[ ,]+/).filter(Boolean), form.elements.mib.value);
};
if (params.get("id") || params.get("serve")) run(params.get("id"), params.getAll("addr"), params.get("mib") ?? "4");
