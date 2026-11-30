// wasi:io (WASI 0.2) for jco-transpiled components using webview-sockets:
// preview2-shim's io with a poll() tuned for a guest that runs its own event
// loop (tokio/mio) and blocks in poll() under JSPI.
//
// Differences from preview2-shim's poll:
//   - Datagrams the guest sent since the last poll go out first, as one
//     WebSocket message per socket (the guest's natural batch boundary).
//   - If something is ready, return without suspending, unless the guest has
//     run for SLICE_MS without yielding; then yield one task (MessageChannel,
//     not setTimeout, which browsers clamp to 4 ms) so socket messages and
//     timers get delivered.
//   - If nothing is ready, suspend until the first pollable is ready.
import * as io from "jco-shim/browser/io.js";
import { flushSends } from "./sockets.js";

export * from "jco-shim/browser/io.js";

// `?slice=<ms>` on the page overrides it (for measurements).
const SLICE_MS = Number(globalThis.location?.search && new URLSearchParams(location.search).get("slice")) || 4;
let lastYield = performance.now();

const channel = new MessageChannel();
const yielded = [];
channel.port1.onmessage = () => yielded.shift()();
function yieldTask() {
  return new Promise((resolve) => {
    yielded.push(resolve);
    channel.port2.postMessage(null);
  });
}

function readyList(list) {
  const ready = [];
  for (let i = 0; i < list.length; i++) if (list[i].ready()) ready.push(i);
  return ready;
}

function pollList(list) {
  if (list.length === 0) throw new Error("poll list must not be empty");
  flushSends();
  const ready = readyList(list);
  const now = performance.now();
  if (ready.length > 0) {
    if (now - lastYield < SLICE_MS) return new Uint32Array(ready);
    return yieldTask().then(() => {
      lastYield = performance.now();
      return new Uint32Array(readyList(list));
    });
  }
  return Promise.race(list.map((pollable) => pollable.block())).then(() => {
    lastYield = performance.now();
    return new Uint32Array(readyList(list));
  });
}

export const poll = { ...io.poll, poll: pollList, pollList };
