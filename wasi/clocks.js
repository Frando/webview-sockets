// wasi:clocks (WASI 0.2) for jco-transpiled components: preview2-shim's
// clocks, with timers on scheduler.postTask where available. Browsers clamp
// nested setTimeout calls to 4 ms, and a guest resumed from a timer callback
// (JSPI) nests every timer it sets; postTask delays are not clamped that way.
import { monotonicClock as shimClock, wallClock } from "jco-shim/browser/clocks.js";
import { pollableCreate } from "jco-shim/browser/io.js";

export { wallClock };

const postTask = globalThis.scheduler && typeof globalThis.scheduler.postTask === "function"
  ? (fn, delay) => globalThis.scheduler.postTask(fn, { delay })
  : (fn, delay) => setTimeout(fn, delay);

function subscribeDuration(duration) {
  if (duration === 0n) return pollableCreate();
  const ms = Number((duration + 999_999n) / 1_000_000n);
  return pollableCreate(new Promise((resolve) => postTask(resolve, ms)));
}

export const monotonicClock = {
  ...shimClock,
  subscribeDuration,
  subscribeInstant(instant) {
    const now = shimClock.now();
    return instant <= now ? pollableCreate() : subscribeDuration(instant - now);
  },
};
