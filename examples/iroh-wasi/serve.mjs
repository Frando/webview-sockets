// Reverse check: the page runs `iroh-echo serve` (n0 relays on, the host's
// interface addresses passed as --local-ip), and a native iroh-echo dials it:
//   1. relays off, only the direct addresses the page's endpoint publishes,
//   2. relays on, only its id and relay URL (the direct path must come up).
//
//   node serve.mjs [mib=1]
//
// Env: CLIENT    command for the native client (default "iroh-echo")
//      TEST_HOST command for the host (as in run.mjs)
//      LOCALADDRS=0 do not pass interface addresses to the page
//      PKG=<dir> load pkg/<dir>/iroh-echo.js (see main.js)
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [mib = "1"] = process.argv.slice(2);
const children = [];
const start = (command, args) => {
  const child = spawn(command[0], [...command.slice(1), ...args], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  return child;
};
const firstLine = (child, pattern, echo = false) => new Promise((resolve, reject) => {
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (echo) console.log(line);
    const match = line.match(pattern);
    if (match) resolve(match);
  });
  child.on("exit", (code) => reject(new Error(`${child.spawnargs[0]} exited with ${code}`)));
});
const cleanup = () => children.forEach((child) => child.kill());
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { cleanup(); process.exit(130); });

const host = start(
  (process.env.TEST_HOST ?? "cargo run -q -p webview-sockets-host --example test-host --").split(" "),
  ["--dir", here, "--auto-grant"],
);
const [, hostPort] = await firstLine(host, /listening on 127\.0\.0\.1:(\d+)/);
const localaddrs = process.env.LOCALADDRS === "0" ? "&localaddrs=0" : "";
const pkg = process.env.PKG ? `&pkg=${process.env.PKG}` : "";
const url = `http://test.localhost:${hostPort}/${process.env.PAGE ?? ""}?serve=1&relay=1${localaddrs}${pkg}`;
console.log(`page ${url}`);
const chrome = start(["node", join(here, "../../host/examples/test-page/run-chrome.mjs"), url, "IROH-WASI", "300000"], []);
const published = firstLine(chrome, /\[stderr\] online in .* addr (.*)$/);
const [, id, , relayUrl] = await firstLine(chrome, /ECHO-SERVER (\S+) (\d+) (\S+)/, true);
const [, addr] = await published;
const directAddrs = [...addr.matchAll(/Ip\(([^)]+)\)/g)].map((match) => match[1]);
console.log(`page endpoint ${id} publishes ${directAddrs.join(" ") || "no direct addresses"}`);

const client = (process.env.CLIENT ?? "iroh-echo").split(" ");
const dial = (label, args) => new Promise((resolve) => {
  const child = start(client, ["dial", id, ...args, "--mib", mib, "--pings", "20", "--connects", "1"]);
  const lines = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    lines.push(line);
    console.log(`[${label}] ${line}`);
  });
  child.on("exit", (code) => resolve({ code, lines }));
});
const direct = await dial("direct", directAddrs);
const viaRelay = await dial("relay", ["--relays", "--relay-url", relayUrl, "--watch", "5"]);
const upgraded = viaRelay.lines.find((line) => line.startsWith("direct after"));
const pass = direct.code === 0 && viaRelay.code === 0 && directAddrs.length > 0 && upgraded && !upgraded.startsWith("direct after -1");
console.log(`${pass ? "PASS" : "FAIL"}: direct dial exit ${direct.code}, relay dial exit ${viaRelay.code}, ${upgraded ?? "no upgrade line"}`);
cleanup();
process.exit(pass ? 0 : 1);
