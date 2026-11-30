// wasi:sockets (WASI 0.3) for jco-transpiled components, backed by
// webview-sockets. Drop-in for `@bytecodealliance/preview3-shim/sockets`.
//
// UDP talks to webviewSockets.udp directly: receive() resolves from the
// socket's message queue (no polling), send() queues into the socket's
// batch, sent as one WebSocket message per microtask. TCP and name lookup
// come from preview3-shim over the preview2 module (./sockets.js here, so
// "not-supported").
//
// bind() is synchronous in WASI 0.3, but opening a host socket is not:
// transpile with `--async-imports 'wasi:sockets/types#[method]udp-socket.bind'`
// so bind can suspend the guest under JSPI.
import shimTypes from "jco-shim3/browser/sockets/types.js";
import ipNameLookup from "jco-shim3/browser/sockets/ip-name-lookup.js";

const MAX_QUEUED = 4096;

class SocketError extends Error {
  constructor(tag) {
    super(tag);
    this.name = "SocketError";
    this.payload = { tag };
  }
}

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

function bindError(err) {
  if (err && err.name === "NotAllowedError") return "access-denied";
  if (err && err.udpCode === "AddrInUse") return "address-in-use";
  if (err && err.name === "InvalidAccessError") return "address-not-bindable";
  return "other";
}

class UdpSocket {
  #family;
  #sock = null;
  #remote = undefined;
  #queue = [];
  #waiter = null; // resolve of a pending receive()
  #error = null;
  #addresses = new Map();

  static create(addressFamily) {
    if (typeof webviewSockets === "undefined") throw new SocketError("not-supported");
    const socket = new UdpSocket();
    socket.#family = addressFamily;
    return socket;
  }

  // Returns a Promise; needs the bind import marked async (see above).
  bind(localAddress) {
    if (this.#sock) throw new SocketError("invalid-state");
    if (localAddress.tag !== this.#family) throw new SocketError("invalid-argument");
    const options = { localAddress: ipText(localAddress) };
    if (localAddress.val.port) options.localPort = localAddress.val.port;
    if (this.#family === "ipv6" && options.localAddress === "0:0:0:0:0:0:0:0") options.ipv6Only = true;
    return webviewSockets.udp.bind(options).then(
      (sock) => this.#attach(sock),
      (err) => {
        console.warn("webview-sockets-wasi: bind failed", err);
        throw new SocketError(bindError(err));
      },
    );
  }

  #attach(sock) {
    this.#sock = sock;
    sock.onmessage = ({ data, address, port }) => {
      const key = `${address}|${port}`;
      let from = this.#addresses.get(key);
      if (!from) {
        if (this.#addresses.size > 64) this.#addresses.clear();
        from = socketAddress(address, port);
        this.#addresses.set(key, from);
      }
      if (this.#waiter) {
        const resolve = this.#waiter;
        this.#waiter = null;
        resolve([data, from]);
      } else if (this.#queue.length < MAX_QUEUED) {
        this.#queue.push([data, from]);
      }
    };
    sock.onerror = ({ message }) => console.warn("webview-sockets-wasi: send error", message);
    sock.onclose = () => {
      this.#error = "connection-aborted";
      if (this.#waiter) this.#waiter(null);
    };
  }

  connect(remoteAddress) {
    if (!this.#sock) throw new SocketError("invalid-state");
    this.#remote = remoteAddress;
  }

  disconnect() {
    this.#remote = undefined;
  }

  send(data, remoteAddress) {
    if (!this.#sock) throw new SocketError("invalid-state");
    if (this.#error) throw new SocketError(this.#error);
    const to = remoteAddress ?? this.#remote;
    if (!to) throw new SocketError("invalid-argument");
    this.#sock.send(data, ipText(to), to.val.port);
  }

  receive() {
    if (!this.#sock) throw new SocketError("invalid-state");
    if (this.#queue.length > 0) return this.#queue.shift();
    if (this.#error) throw new SocketError(this.#error);
    return new Promise((resolve, reject) => {
      this.#waiter = (value) => (value ? resolve(value) : reject(new SocketError(this.#error)));
    });
  }

  getLocalAddress() {
    if (!this.#sock) throw new SocketError("invalid-state");
    return socketAddress(this.#sock.localAddress, this.#sock.localPort);
  }
  getRemoteAddress() {
    if (!this.#remote) throw new SocketError("invalid-state");
    return this.#remote;
  }
  getAddressFamily() {
    return this.#family;
  }
  getUnicastHopLimit() {
    return 64;
  }
  setUnicastHopLimit() {}
  getReceiveBufferSize() {
    return 2n * 1024n * 1024n;
  }
  setReceiveBufferSize() {}
  getSendBufferSize() {
    return 2n * 1024n * 1024n;
  }
  setSendBufferSize() {}

  [Symbol.dispose || Symbol.for("dispose")]() {
    if (this.#sock) this.#sock.close();
  }
}

export const types = { ...shimTypes, UdpSocket };
export { ipNameLookup };
