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
// TCP (client side: connect, streams, shutdown; no listen) maps to
// webviewSockets.tcp.connect, one host TCP connection per socket; name
// lookup to webviewSockets.tcp.lookup (the host's resolver).
import { pollableCreate, inputStreamCreate, outputStreamCreate, ioErrorCreate } from "jco-shim/browser/io.js";
import { WasiResource } from "jco-shim/common/resource.js";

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

// Whether `remote` (a wasi ipv6 socket address) can be reached from `sock`:
// loopback and link-local always, other addresses only if the host reports a
// (non-link-local) IPv6 interface address for the socket.
function reachableIpv6(sock, remote) {
  const [first] = remote.val.address;
  const loopback = ipText(remote) === "0:0:0:0:0:0:0:1";
  const linkLocal = (first & 0xffc0) === 0xfe80;
  return loopback || linkLocal || (sock.interfaceAddrs ?? []).some((addr) => addr.address.includes(":"));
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

function ipAddress(text) {
  if (text.includes(":")) return { tag: "ipv6", val: parseIpv6(text) };
  return { tag: "ipv4", val: text.split(".").map(Number) };
}

// Polls `ready` on a short timer: WebSocket has no "buffer drained" event.
function waitUntil(ready) {
  return new Promise((resolve) => {
    const check = () => (ready() ? resolve() : setTimeout(check, 1));
    check();
  });
}

// ---- ip-name-lookup ----

class ResolveAddressStream extends WasiResource {
  constructor(name) {
    super();
    this._done = false;
    this._error = null;
    this._addrs = [];
    this._signal = new Signal();
    webviewSockets.tcp.lookup(name).then(
      (addrs) => {
        this._addrs = addrs.map(ipAddress);
        this._done = true;
        this._signal.wake();
      },
      (err) => {
        this._error = err && err.udpCode === "NameNotResolved" ? "name-unresolvable" : errorCode(err);
        if (this._error === "unknown") this._error = "name-unresolvable";
        this._done = true;
        this._signal.wake();
      },
    );
  }
  resolveNextAddress() {
    if (!this._done) throw "would-block";
    if (this._error) throw this._error;
    return this._addrs.shift();
  }
  subscribe() {
    return pollableCreate({ ready: () => this._done, wait: () => this._signal.promise });
  }
}

export const ipNameLookup = {
  ResolveAddressStream,
  resolveAddresses(_network, name) {
    if (typeof webviewSockets === "undefined" || !webviewSockets.tcp) throw "not-supported";
    return new ResolveAddressStream(name);
  },
};

// ---- tcp ----

// Bytes buffered towards the host before check-write returns 0.
const TCP_MAX_BUFFERED = 1024 * 1024;
// Largest write permit.
const TCP_PERMIT = 64n * 1024n;

class TcpSocket extends WasiResource {
  constructor(family) {
    super();
    this._family = family;
    this._local = null;
    this._connect = null; // { done, error, conn }
    this._connected = false;
    this._signal = new Signal();
    // Receive side.
    this._queue = [];
    this._queued = 0;
    this._eof = false;
    this._error = null;
    this._received = new Signal();
    this._sendShut = false;
  }

  startBind(_network, localAddress) {
    if (this._local || this._connect) throw "invalid-state";
    if (localAddress.tag !== this._family) throw "invalid-argument";
    this._local = localAddress; // The host picks the real local address on connect.
  }
  finishBind() {
    if (!this._local) throw "not-in-progress";
  }

  startConnect(_network, remoteAddress) {
    if (this._connect) throw "invalid-state";
    if (remoteAddress.tag !== this._family) throw "invalid-argument";
    if (typeof webviewSockets === "undefined" || !webviewSockets.tcp) throw "not-supported";
    const connect = { done: false, error: null, conn: null };
    this._connect = connect;
    this._remote = remoteAddress;
    webviewSockets.tcp.connect(ipText(remoteAddress), remoteAddress.val.port).then(
      (conn) => {
        connect.conn = conn;
        connect.done = true;
        conn.ondata = (data) => {
          this._queue.push(data);
          this._queued += data.length;
          this._received.wake();
        };
        conn.onend = () => {
          this._eof = true;
          this._received.wake();
        };
        conn.onclose = (event) => {
          if (!this._eof) this._error = event.error ? event.error.message : "connection closed";
          this._eof = true;
          this._received.wake();
        };
        this._signal.wake();
      },
      (err) => {
        console.warn("webview-sockets-wasi: tcp connect failed", err);
        const code = errorCode(err);
        connect.error = code === "unknown" ? "connection-refused" : code;
        connect.done = true;
        this._signal.wake();
      },
    );
  }

  finishConnect() {
    const connect = this._connect;
    if (!connect || this._connected) throw "not-in-progress";
    if (!connect.done) throw "would-block";
    if (connect.error) throw connect.error;
    this._connected = true;
    const conn = connect.conn;
    const self = this;
    const input = inputStreamCreate({
      read(len) {
        if (self._queue.length === 0) {
          if (self._error) throw { tag: "last-operation-failed", val: ioErrorCreate(self._error) };
          if (self._eof) throw { tag: "closed" };
          return new Uint8Array(0);
        }
        const max = Number(len);
        const head = self._queue[0];
        if (head.length <= max) {
          self._queue.shift();
          self._queued -= head.length;
          return head;
        }
        self._queue[0] = head.subarray(max);
        self._queued -= max;
        return head.subarray(0, max);
      },
      blockingRead(len) {
        return this.handler.read.call(this, len);
      },
      subscribe() {
        return pollableCreate({
          ready: () => self._queue.length > 0 || self._eof,
          wait: () => self._received.promise,
        });
      },
    });
    const ready = () => self._error !== null || conn.bufferedAmount < TCP_MAX_BUFFERED;
    const output = outputStreamCreate({
      checkWrite() {
        if (self._error) throw { tag: "last-operation-failed", val: ioErrorCreate(self._error) };
        if (self._sendShut) throw { tag: "closed" };
        return ready() ? TCP_PERMIT : 0n;
      },
      write(buf) {
        conn.send(buf);
      },
      flush() {},
      blockingFlush() {},
      subscribe() {
        return pollableCreate({ ready, wait: () => waitUntil(ready) });
      },
    });
    return [input, output];
  }

  startListen() {
    throw "not-supported";
  }
  finishListen() {
    throw "not-supported";
  }
  accept() {
    throw "not-supported";
  }

  localAddress() {
    if (this._connected) {
      const conn = this._connect.conn;
      return socketAddress(conn.localAddress, conn.localPort);
    }
    if (this._local) return this._local;
    throw "invalid-state";
  }
  remoteAddress() {
    if (!this._connected) throw "invalid-state";
    return this._remote;
  }
  isListening() {
    return false;
  }
  addressFamily() {
    return this._family;
  }
  setListenBacklogSize() {
    throw "not-supported";
  }
  keepAliveEnabled() {
    return false;
  }
  setKeepAliveEnabled() {}
  keepAliveIdleTime() {
    return 7200n * 1000000000n;
  }
  setKeepAliveIdleTime() {}
  keepAliveInterval() {
    return 75n * 1000000000n;
  }
  setKeepAliveInterval() {}
  keepAliveCount() {
    return 9;
  }
  setKeepAliveCount() {}
  hopLimit() {
    return 64;
  }
  setHopLimit() {}
  receiveBufferSize() {
    return 1024n * 1024n;
  }
  setReceiveBufferSize() {}
  sendBufferSize() {
    return 1024n * 1024n;
  }
  setSendBufferSize() {}

  subscribe() {
    return pollableCreate({
      ready: () => !this._connect || this._connect.done,
      wait: () => this._signal.promise,
    });
  }

  shutdown(how) {
    if (!this._connected) throw "invalid-state";
    if ((how === "send" || how === "both") && !this._sendShut) {
      this._sendShut = true;
      this._connect.conn.shutdown();
    }
    if (how === "receive" || how === "both") {
      this._queue = [];
      this._eof = true;
    }
  }

  [symbolDispose]() {
    if (this._connect && this._connect.conn) this._connect.conn.close();
  }
}

export const tcp = { TcpSocket };
export const tcpCreateSocket = {
  createTcpSocket(family) {
    if (typeof webviewSockets === "undefined" || !webviewSockets.tcp) throw "not-supported";
    return new TcpSocket(family);
  },
};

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
    // A host connect() fails without a route; the bridge has no connect, so
    // treat a host without IPv6 interface addresses as having no IPv6 route.
    // Programs probe IPv6 this way (netwatch on WASI).
    if (remoteAddress?.tag === "ipv6" && !reachableIpv6(state.sock, remoteAddress)) throw "remote-unreachable";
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
