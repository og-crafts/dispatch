//! Connection errors in plain words. Rust and the OS describe a failed connection as
//! "error sending request for url (…): client error (Connect): tcp connect error: No connection could be made
//! because the target machine actively refused it. (os error 10061)"; people need the reason, not the chain.

use std::error::Error as _;
use std::io::ErrorKind;

/// Why a connection failed, from the OS error kind and the error chain's text.
pub fn reason(kind: Option<ErrorKind>, chain: &str) -> String {
    let lower = chain.to_lowercase();
    if lower.contains("dns error") || lower.contains("failed to lookup address") || lower.contains("no such host") {
        return "the host name couldn’t be found. Check the address.".into();
    }
    match kind {
        Some(ErrorKind::ConnectionRefused) => "nothing answered on that port. Is the server running?".into(),
        Some(ErrorKind::TimedOut) => "the server didn’t answer in time.".into(),
        Some(ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted) => "the server closed the connection.".into(),
        Some(ErrorKind::AddrNotAvailable | ErrorKind::HostUnreachable | ErrorKind::NetworkUnreachable) => {
            "that address can’t be reached from this computer.".into()
        }
        _ => tidy(chain),
    }
}

/// Drops the OS error number ("(os error 10061)") that ends many OS messages.
pub fn tidy(msg: &str) -> String {
    let mut out = msg.to_string();
    while let Some(i) = out.find(" (os error ") {
        match out[i..].find(')') {
            Some(j) => out.replace_range(i..i + j + 1, ""),
            None => break,
        }
    }
    out
}

/// "Couldn’t connect to host:port: <reason>". Only the host and port are named: the rest of a URL can hold secrets.
pub fn connect_message(e: &reqwest::Error, chain: &str) -> String {
    let mut kind = None;
    let mut src = e.source();
    while let Some(s) = src {
        if let Some(io) = s.downcast_ref::<std::io::Error>() {
            kind = Some(io.kind());
            break;
        }
        src = s.source();
    }
    let place = e
        .url()
        .and_then(|u| u.host_str().map(|h| match u.port_or_known_default() { Some(p) => format!(" to {h}:{p}"), None => format!(" to {h}") }))
        .unwrap_or_default();
    format!("Couldn’t connect{place}: {}", reason(kind, chain))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_why_in_plain_words() {
        assert_eq!(reason(Some(ErrorKind::ConnectionRefused), "tcp connect error (os error 10061)"), "nothing answered on that port. Is the server running?");
        assert_eq!(reason(Some(ErrorKind::TimedOut), "x"), "the server didn’t answer in time.");
        assert_eq!(reason(Some(ErrorKind::ConnectionReset), "x"), "the server closed the connection.");
        assert_eq!(reason(None, "client error (Connect): dns error: No such host is known. (os error 11001)"), "the host name couldn’t be found. Check the address.");
        assert_eq!(reason(None, "dns error: failed to lookup address information: Name or service not known"), "the host name couldn’t be found. Check the address.");
    }

    #[test]
    fn drops_os_error_numbers_from_anything_else() {
        assert_eq!(tidy("Access is denied. (os error 5)"), "Access is denied.");
        assert_eq!(tidy("a (os error 1): b (os error 2)"), "a: b");
        assert_eq!(tidy("nothing to drop"), "nothing to drop");
        assert_eq!(reason(Some(ErrorKind::PermissionDenied), "Access is denied. (os error 5)"), "Access is denied.");
    }

    #[tokio::test]
    async fn a_refused_connection_names_host_and_port_only() {
        // Bind then drop a listener: its port is free, so the connect is refused.
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let url = format!("http://127.0.0.1:{port}/users?token=s3cret");
        let e = reqwest::Client::new().get(&url).send().await.unwrap_err();
        assert!(e.is_connect());
        let msg = connect_message(&e, &e.to_string());
        assert_eq!(msg, format!("Couldn’t connect to 127.0.0.1:{port}: nothing answered on that port. Is the server running?"));
        assert!(!msg.contains("s3cret") && !msg.contains("os error"));
    }
}
