//! TCP client connections and name lookups on [`TCP_WS_PATH`] (prototype).
//!
//! One WebSocket carries one outgoing TCP connection or one name lookup.
//! Same session tokens, grants and per-tab limits as UDP. Wire format
//! (binary, big endian, `addr`/`dns`/`host` as in the UDP protocol):
//!
//! ```text
//! page -> host, first message:
//!   OPEN       0x20  u8 version=2  u8[32] token  u8 op
//!              op 1 connect: dns  host  u16 port
//!              op 2 lookup:  dns  host
//! host -> page:
//!   CONNECTED  0x21  addr local  addr remote      (then stream bytes)
//!   ADDRS      0x22  u8 n  addr[n]               (port 0; then close 1000)
//!   ERROR      0x03  as in the UDP protocol      (then close)
//! after CONNECTED, both ways:
//!   binary message with n > 0 bytes: stream data
//!   empty binary message: end of stream (page: shutdown(write); host: peer sent FIN)
//! ```
//!
//! The host sets `TCP_NODELAY` on every connection. Closing the WebSocket
//! closes the TCP connection.

use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use axum::{
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::oneshot,
};
use tracing::{Instrument, debug, field, info_span};
use webview_sockets_proto::{DnsQueryType, ErrorCode, TOKEN_LEN, close_code};

use crate::{
    UdpHost, policy,
    session::{Reject, close, lookup_all, send_error},
};

/// WebSocket path for TCP connections and name lookups.
pub const TCP_WS_PATH: &str = "/.well-known/webview-sockets/tcp";

const KIND_OPEN: u8 = 0x20;
const KIND_CONNECTED: u8 = 0x21;
const KIND_ADDRS: u8 = 0x22;
const OP_CONNECT: u8 = 1;
const OP_LOOKUP: u8 = 2;
/// Time allowed for the TCP handshake.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Read buffer per connection; one WebSocket message per read.
const READ_LEN: usize = 64 * 1024;

pub(crate) async fn upgrade(
    State(host): State<UdpHost>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !host.enabled() {
        return (StatusCode::FORBIDDEN, "sockets are turned off").into_response();
    }
    let header_value = |name| headers.get(name).and_then(|value| value.to_str().ok());
    let origin = match policy::check_upgrade(
        header_value(header::HOST),
        header_value(header::ORIGIN),
        &host.inner.config.host_policy,
    ) {
        Ok(origin) => origin.to_string(),
        Err(reason) => return (StatusCode::FORBIDDEN, reason).into_response(),
    };
    let max_len = host.inner.config.limits.max_message_len;
    ws.max_message_size(max_len)
        .max_frame_size(max_len)
        .on_upgrade(move |ws| {
            let span = info_span!("tcp", %origin, tab = field::Empty);
            run(host, origin, ws).instrument(span)
        })
}

enum Open {
    Connect { host: String, port: u16, dns: Option<DnsQueryType> },
    Lookup { host: String, dns: Option<DnsQueryType> },
}

fn decode_open(msg: &[u8]) -> Option<([u8; TOKEN_LEN], Open)> {
    let (&kind, rest) = msg.split_first()?;
    if kind != KIND_OPEN || rest.first() != Some(&webview_sockets_proto::VERSION) {
        return None;
    }
    let token: [u8; TOKEN_LEN] = rest.get(1..1 + TOKEN_LEN)?.try_into().ok()?;
    let rest = &rest[1 + TOKEN_LEN..];
    let (&op, rest) = rest.split_first()?;
    let (&dns, rest) = rest.split_first()?;
    let dns = match dns {
        0 => None,
        4 => Some(DnsQueryType::Ipv4),
        6 => Some(DnsQueryType::Ipv6),
        _ => return None,
    };
    let (&len, rest) = rest.split_first()?;
    let host = std::str::from_utf8(rest.get(..len as usize)?).ok()?.to_string();
    let rest = &rest[len as usize..];
    match op {
        OP_CONNECT if rest.len() == 2 => Some((token, Open::Connect {
            host,
            port: u16::from_be_bytes([rest[0], rest[1]]),
            dns,
        })),
        OP_LOOKUP if rest.is_empty() => Some((token, Open::Lookup { host, dns })),
        _ => None,
    }
}

fn put_addr(out: &mut Vec<u8>, addr: SocketAddr) {
    match addr.ip().to_canonical() {
        IpAddr::V4(ip) => {
            out.push(4);
            out.extend_from_slice(&ip.octets());
        }
        IpAddr::V6(ip) => {
            out.push(6);
            out.extend_from_slice(&ip.octets());
        }
    }
    out.extend_from_slice(&addr.port().to_be_bytes());
}

async fn run(host: UdpHost, origin: String, mut ws: WebSocket) {
    match setup(&host, &origin, &mut ws).await {
        Ok(Some((guard, close_rx, stream))) => {
            let code = pump(&mut ws, stream, close_rx).await;
            drop(guard);
            if let Some(code) = code {
                close(ws, code).await;
            }
        }
        Ok(None) => close(ws, close_code::NORMAL).await,
        Err(reject) => {
            debug!(code = reject.code.name(), message = %reject.message, "tcp open rejected");
            send_error(&mut ws, reject.code, &reject.message).await.ok();
            close(ws, reject.close).await;
        }
    }
}

/// Handles OPEN: answers a lookup (returns `None`) or connects.
async fn setup(
    host: &UdpHost,
    origin: &str,
    ws: &mut WebSocket,
) -> Result<Option<(crate::session::SessionGuard, oneshot::Receiver<u16>, TcpStream)>, Reject> {
    let limits = &host.inner.config.limits;
    let msg = match tokio::time::timeout(limits.hello_timeout, ws.recv()).await {
        Ok(Some(Ok(Message::Binary(msg)))) => msg,
        _ => return Err(Reject::new(ErrorCode::InvalidInput, "expected OPEN")),
    };
    let (token, open) =
        decode_open(&msg).ok_or_else(|| Reject::new(ErrorCode::InvalidInput, "bad OPEN"))?;
    let (guard, close_rx) = host.register(&token, origin)?;
    tracing::Span::current().record("tab", guard.tab.0);
    match open {
        Open::Lookup { host: name, dns } => {
            let addrs = lookup_all(&name, dns, limits).await?;
            let mut out = vec![KIND_ADDRS, addrs.len().min(255) as u8];
            for ip in addrs.iter().take(255) {
                put_addr(&mut out, SocketAddr::new(*ip, 0));
            }
            debug!(%name, ?addrs, "lookup");
            ws.send(Message::Binary(out.into()))
                .await
                .map_err(|_| Reject::new(ErrorCode::Io, "websocket closed"))?;
            Ok(None)
        }
        Open::Connect { host: name, port, dns } => {
            let ips = lookup_all(&name, dns, limits).await?;
            let mut last_err = None;
            for ip in ips {
                let remote = policy::check_destination(SocketAddr::new(ip, port))
                    .map_err(|reason| Reject::new(ErrorCode::InvalidInput, reason))?;
                match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(remote)).await {
                    Ok(Ok(stream)) => {
                        stream.set_nodelay(true).ok();
                        let local = stream
                            .local_addr()
                            .map_err(|err| Reject::new(ErrorCode::Io, err.to_string()))?;
                        let mut out = vec![KIND_CONNECTED];
                        put_addr(&mut out, local);
                        put_addr(&mut out, remote);
                        ws.send(Message::Binary(out.into()))
                            .await
                            .map_err(|_| Reject::new(ErrorCode::Io, "websocket closed"))?;
                        debug!(%local, %remote, "tcp connected");
                        return Ok(Some((guard, close_rx, stream)));
                    }
                    Ok(Err(err)) => last_err = Some(format!("connect {remote}: {err}")),
                    Err(_) => last_err = Some(format!("connect {remote}: timed out")),
                }
            }
            Err(Reject::new(
                ErrorCode::Io,
                last_err.unwrap_or_else(|| format!("no address for {name}")),
            ))
        }
    }
}

/// Copies bytes both ways until both directions ended, one side failed, or
/// the host closes the session (revoked, navigated, setting off).
async fn pump(
    ws: &mut WebSocket,
    stream: TcpStream,
    mut close_rx: oneshot::Receiver<u16>,
) -> Option<u16> {
    let (mut rd, mut wr) = stream.into_split();
    let mut buf = vec![0u8; READ_LEN];
    let (mut read_open, mut write_open) = (true, true);
    while read_open || write_open {
        tokio::select! {
            code = &mut close_rx => return Some(code.unwrap_or(close_code::NORMAL)),
            res = rd.read(&mut buf), if read_open => match res {
                Ok(n) => {
                    if n == 0 {
                        read_open = false;
                    }
                    if ws.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() {
                        return None;
                    }
                }
                Err(err) => {
                    debug!(%err, "tcp read failed");
                    return Some(close_code::IO_ERROR);
                }
            },
            msg = ws.recv() => match msg {
                Some(Ok(Message::Binary(data))) if write_open => {
                    if data.is_empty() {
                        write_open = false;
                        wr.shutdown().await.ok();
                    } else if let Err(err) = wr.write_all(&data).await {
                        debug!(%err, "tcp write failed");
                        return Some(close_code::IO_ERROR);
                    }
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return None,
                Some(Ok(_)) => return Some(1002),
            },
        }
    }
    Some(close_code::NORMAL)
}
