// End-to-end check: starts an iroh-echo server and the webview-sockets
// test-host serving this directory, then runs the page in headless Chrome,
// which dials the server from wasm over host UDP sockets.
//
//   node run.mjs [mib=4] [extra query, e.g. "pings=50&connects=3"]
//
// Env: SERVER  command for the native server (default "iroh-echo serve")
//      TEST_HOST command for the host (default "cargo run -q -p webview-sockets-host --example test-host --")
//      PAGE=p3.html for the wasm32-wasip3 build
//      HEADED=1 print the URL and keep the servers running instead of starting Chrome
//      RELAYS=1 server and page use the n0 relays; the page gets the server's
//               relay URL (and its direct address unless RELAY_ONLY=1)
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [mib = "4", extra = ""] = process.argv.slice(2);
const children = [];
const start = (command, args) => {
  const child = spawn(command[0], [...command.slice(1), ...args], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  return child;
};
const firstLine = (child, pattern) => new Promise((resolve, reject) => {
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const match = line.match(pattern);
    if (match) resolve(match);
  });
  child.on("exit", (code) => reject(new Error(`${child.spawnargs[0]} exited with ${code}`)));
});
const cleanup = () => children.forEach((child) => child.kill());
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { cleanup(); process.exit(130); });

const relays = Boolean(process.env.RELAYS);
const server = start((process.env.SERVER ?? "iroh-echo serve").split(" "), relays ? ["--relays"] : []);
const [, id, serverPort, relayUrl] = await firstLine(server, /^ECHO-SERVER (\S+) (\d+) ?(\S+)?/);
const host = start(
  (process.env.TEST_HOST ?? "cargo run -q -p webview-sockets-host --example test-host --").split(" "),
  ["--dir", here, "--auto-grant"],
);
const [, hostPort] = await firstLine(host, /listening on 127\.0\.0\.1:(\d+)/);
const addr = relays && process.env.RELAY_ONLY ? "" : `&addr=127.0.0.1:${serverPort}`;
const relay = relays ? `&relay=${encodeURIComponent(relayUrl)}` : "";
const url = `http://test.localhost:${hostPort}/${process.env.PAGE ?? ""}?id=${id}${addr}${relay}&mib=${mib}${extra ? `&${extra}` : ""}`;
console.log(`server ${id} on udp ${serverPort}\npage ${url}`);
if (process.env.HEADED) {
  console.log("open the URL in Chrome (137+, JSPI); Ctrl-C to stop");
  await new Promise(() => {});
}
const chrome = spawn("node", [join(here, "../../host/examples/test-page/run-chrome.mjs"), url, "IROH-WASI", "300000"], { stdio: "inherit" });
const code = await new Promise((resolve) => chrome.on("exit", resolve));
cleanup();
process.exit(code);
