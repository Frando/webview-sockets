// wasi:sockets (WASI 0.2) for jco-transpiled components, backed by
// webview-sockets: every UDP socket the component opens is a real UDP socket
// in the host app, reached over the page's webview-sockets bridge.
//
// Drop-in replacement for `@bytecodealliance/preview2-shim/sockets` (map it
// with an import map or a bundler alias). Needs:
//   - `window.webviewSockets` (the injected script, or the test-host polyfill)
//   - `jco-shim/` mapped to preview2-shim's `dist/` (for the shared
//     Pollable class), and `./io.js` from this directory as the
//     `@bytecodealliance/preview2-shim/io` module (flushes sends on poll).
//
// UDP maps 1:1: bind -> webviewSockets.udp.bind, send -> Socket.send (the
// socket coalesces all datagrams sent between two polls into one WebSocket
// message), received datagrams are queued until the guest calls receive().
// TCP and name lookup are not supported yet (they throw "not-supported").
import { pollableCreate } from "jco-shim/browser/io.js";
import { WasiResource } from "jco-shim/common/resource.js";
import { tcp as unsupportedTcp, tcpCreateSocket as unsupportedTcpCreate } from "jco-shim/browser/sockets.js";

const symbolDispose = Symbol.dispose || Symbol.for("dispose");

// Datagrams queued per socket before new ones are dropped (UDP semantics).
const MAX_QUEUED = 4096;
// Bytes buffered towards the host before checkSend() asks the guest to wait.
const MAX_BUFFERED = 4 * 1024 * 1024;
// Datagrams the guest may send per checkSend() permit.
const SEND_PERMIT = 64n;

// Sockets with datagrams waiting for the next flush (see io.js).
const dirty = new Set();

/** Sends every datagram queued since the last poll. Called by io.js. */
export function flushSends() {
  for (const sock of dirty) sock.flush();
  dirty.clear();
}

const unsupported = () => {
  throw "not-supported";
};

// ---- addresses ----

function ipText(address) {
  if (address.tag === "ipv4") return address.val.address.join(".");
  return address.val.address.map((part) => part.toString(16)).join(":");
}

function parseIpv6(text) {
  const [head, tail] = text.includes("::") ? text.split("::") : [text, null];
  const parse = (part) => (part ? part.split(":").map((group) => parseInt(group, 16)) : []);
  const left = parse(head);
  const right = parse(tail);
  if (tail === null) return left;
  return [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
}

function socketAddress(address, port) {
  if (address.includes(":")) {
    return { tag: "ipv6", val: { port, flowInfo: 0, address: parseIpv6(address), scopeId: 0 } };
  }
  return { tag: "ipv4", val: { port, address: address.split(".").map(Number) } };
}

// Caches the WASI form of the last few source addresses (usually one peer).
class AddressCache {
  constructor() {
    this.map = new Map();
  }
  get(address, port) {
    const key = `${address}|${port}`;
    let value = this.map.get(key);
    if (!value) {
      if (this.map.size > 64) this.map.clear();
      value = socketAddress(address, port);
      this.map.set(key, value);
    }
    return value;
  }
}

function errorCode(err) {
  switch (err && err.name) {
    case "NotAllowedError":
      return "access-denied";
    case "InvalidAccessError":
      return "address-not-bindable";
    case "NotSupportedError":
      return "not-supported";
    default:
      return err && err.udpCode === "AddrInUse" ? "address-in-use" : "unknown";
  }
}

// A promise with its resolve function, re-armed after each wake.
class Signal {
  constructor() {
    this.arm();
  }
  arm() {
    this.promise = new Promise((resolve) => (this.resolve = resolve));
  }
  wake() {
    const resolve = this.resolve;
    this.arm();
    resolve();
  }
}

// ---- network ----

class Network extends WasiResource {}
const defaultNetwork = new Network();

export const network = { Network };
export const instanceNetwork = { instanceNetwork: () => defaultNetwork };

class ResolveAddressStream extends WasiResource {
  resolveNextAddress = unsupported;
  subscribe = unsupported;
}

export const ipNameLookup = { ResolveAddressStream, resolveAddresses: unsupported };

// TCP: not yet, the stub classes from preview2-shim.
export const tcp = unsupportedTcp;
export const tcpCreateSocket = unsupportedTcpCreate;

// ---- udp ----

class IncomingDatagramStream extends WasiResource {
  receive(maxResults) {
    const state = this._state;
    const queue = state.queue;
    if (queue.length === 0) {
      if (state.error) throw state.error;
      return [];
    }
    const max = Number(maxResults);
    return queue.length <= max ? queue.splice(0) : queue.splice(0, max);
  }
  subscribe() {
    const state = this._state;
    return pollableCreate({
      ready: () => state.queue.length > 0 || state.error !== null,
      wait: () => state.received.promise,
    });
  }
  [symbolDispose]() {}
}

class OutgoingDatagramStream extends WasiResource {
  checkSend() {
    const state = this._state;
    if (state.error) throw state.error;
    return state.sock.bufferedAmount < MAX_BUFFERED ? SEND_PERMIT : 0n;
  }
  send(datagrams) {
    const state = this._state;
    if (state.error) throw state.error;
    const sock = state.sock;
    for (const datagram of datagrams) {
      const to = datagram.remoteAddress ?? state.remote;
      if (!to) throw "invalid-argument";
      if (state.remote && datagram.remoteAddress && ipText(to) !== ipText(state.remote)) throw "invalid-argument";
      try {
        sock.send(datagram.data, ipText(to), to.val.port);
      } catch (err) {
        console.warn("webview-sockets-wasi: send failed", err);
        throw "unknown";
      }
    }
    dirty.add(sock);
    return BigInt(datagrams.length);
  }
  subscribe() {
    const state = this._state;
    const ready = () => state.error !== null || state.sock.bufferedAmount < MAX_BUFFERED;
    // No event for a draining WebSocket buffer, so check on a short timer.
    const wait = () =>
      new Promise((resolve) => {
        const check = () => (ready() ? resolve() : setTimeout(check, 1));
        check();
      });
    return pollableCreate({ ready, wait });
  }
  [symbolDispose]() {}
}

class UdpSocket extends WasiResource {
  constructor(family) {
    super();
    this._family = family;
    this._bind = null; // { done, error, sock }
    this._bound = false;
    this._state = null;
    this._bindSignal = new Signal();
  }

  startBind(_network, localAddress) {
    if (this._bind) throw "invalid-state";
    if (localAddress.tag !== this._family) throw "invalid-argument";
    const options = { localAddress: ipText(localAddress) };
    if (localAddress.val.port) options.localPort = localAddress.val.port;
    // WASI sockets are never dual-stack.
    if (this._family === "ipv6" && options.localAddress === "0:0:0:0:0:0:0:0") options.ipv6Only = true;
    const bind = { done: false, error: null, sock: null };
    this._bind = bind;
    webviewSockets.udp.bind(options).then(
      (sock) => {
        bind.sock = sock;
        bind.done = true;
        this._attach(sock);
        this._bindSignal.wake();
      },
      (err) => {
        console.warn("webview-sockets-wasi: bind failed", err);
        bind.error = errorCode(err);
        bind.done = true;
        this._bindSignal.wake();
      },
    );
  }

  finishBind() {
    const bind = this._bind;
    if (!bind || this._bound) throw "not-in-progress";
    if (!bind.done) throw "would-block";
    if (bind.error) throw bind.error;
    this._bound = true;
  }

  _attach(sock) {
    const state = {
      sock,
      queue: [],
      error: null,
      remote: undefined,
      received: new Signal(),
      addresses: new AddressCache(),
    };
    this._state = state;
    sock.onmessage = ({ data, address, port }) => {
      if (state.queue.length >= MAX_QUEUED) return;
      if (state.remote && (port !== state.remote.val.port)) return;
      const wasEmpty = state.queue.length === 0;
      state.queue.push({ data, remoteAddress: state.addresses.get(address, port) });
      if (wasEmpty) state.received.wake();
    };
    sock.onerror = ({ message }) => console.warn("webview-sockets-wasi: send error", message);
    sock.onclose = (event) => {
      state.error = "connection-aborted";
      if (event.error) console.warn("webview-sockets-wasi: socket closed", event.error.message);
      state.received.wake();
    };
  }

  stream(remoteAddress) {
    if (!this._bound) throw "invalid-state";
    const state = this._state;
    state.remote = remoteAddress;
    const incoming = new IncomingDatagramStream();
    incoming._state = state;
    const outgoing = new OutgoingDatagramStream();
    outgoing._state = state;
    return [incoming, outgoing];
  }

  localAddress() {
    if (!this._bound) throw "invalid-state";
    const sock = this._state.sock;
    return socketAddress(sock.localAddress, sock.localPort);
  }

  remoteAddress() {
    if (!this._state || !this._state.remote) throw "invalid-state";
    return this._state.remote;
  }

  addressFamily() {
    return this._family;
  }

  unicastHopLimit() {
    return 64;
  }
  setUnicastHopLimit() {}
  receiveBufferSize() {
    return 2n * 1024n * 1024n;
  }
  setReceiveBufferSize() {}
  sendBufferSize() {
    return 2n * 1024n * 1024n;
  }
  setSendBufferSize() {}

  subscribe() {
    return pollableCreate({
      ready: () => !this._bind || this._bind.done,
      wait: () => this._bindSignal.promise,
    });
  }

  [symbolDispose]() {
    if (this._state) {
      dirty.delete(this._state.sock);
      this._state.sock.close();
    }
  }
}

export const udp = { IncomingDatagramStream, OutgoingDatagramStream, UdpSocket };

export const udpCreateSocket = {
  createUdpSocket(family) {
    if (typeof webviewSockets === "undefined") throw "not-supported";
    return new UdpSocket(family);
  },
};
