// Runs the iroh-echo component (pkg/iroh-echo/, or pkg/iroh-echo-p3/ from p3.html) as `iroh-echo dial <id> <addr>`.
// Query parameters: id, addr (ip:port, may repeat), mib, pings, connects,
// chacha=1 (prefer ChaCha20-Poly1305), relay=<url> (relays on, dial via this
// relay URL; addr is optional then), watch=<s> (report relay -> direct upgrade).
// With `id` in the URL it starts at once; the title becomes
// "IROH-WASI PASS <RESULT json>" or "IROH-WASI FAIL <error>" for run-chrome.mjs.
import { _setArgs, _setStdout, _setStderr } from "@bytecodealliance/preview2-shim/cli";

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

async function run(id, addrs, mib) {
  const args = ["iroh-echo", "dial", id, ...addrs, "--mib", String(mib)];
  for (const name of ["pings", "connects"]) if (params.get(name)) args.push(`--${name}`, params.get(name));
  if (params.get("chacha")) args.push("--chacha");
  if (params.get("relay")) args.push("--relays", "--relay-url", params.get("relay"));
  if (params.get("watch")) args.push("--watch", params.get("watch"));
  _setArgs(args);
  log.textContent += `$ ${args.join(" ")}\n`;
  const t0 = performance.now();
  try {
    const { run } = await import(window.IROH_WASI_COMPONENT ?? "./pkg/iroh-echo/iroh-echo.js");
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
if (params.get("id")) run(params.get("id"), params.getAll("addr"), params.get("mib") ?? "4");
