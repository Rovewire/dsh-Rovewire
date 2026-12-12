//! R0 relay-probe: stdio NDJSON bridge to a TCP worker.
//!
//! The host's connection layer spawns this executable and speaks one NDJSON
//! frame per line on stdin/stdout. Every line is forwarded verbatim to the
//! worker endpoint (normally reachable through `adb reverse`) and every line
//! the worker writes is forwarded back, so the plugin above sees exactly the
//! bytes the worker produced and never learns about the hop.
//!
//! The executable is a development probe for R0, not the R1 gateway client. It
//! deliberately interprets nothing: framing, correlation, and validation stay
//! in the TypeScript transport.

use std::io::{self, BufRead, BufReader, Write};
use std::net::{Shutdown, TcpStream};
use std::process::ExitCode;
use std::thread;
use std::time::{Duration, Instant};

const DEFAULT_RELAY: &str = "127.0.0.1:19301";
const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 5_000;
const CONNECT_RETRY_MS: u64 = 50;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("relay-probe: {error}");
            ExitCode::from(3)
        }
    }
}

fn run() -> Result<(), String> {
    let mut relay = DEFAULT_RELAY.to_string();
    let mut timeout = Duration::from_millis(DEFAULT_CONNECT_TIMEOUT_MS);
    let mut args = std::env::args().skip(1);
    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--relay" => {
                relay = args
                    .next()
                    .ok_or_else(|| "--relay requires a host:port value".to_string())?;
            }
            "--connect-timeout-ms" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--connect-timeout-ms requires an integer".to_string())?;
                let parsed: u64 = value
                    .parse()
                    .map_err(|_| "--connect-timeout-ms must be a non-negative integer".to_string())?;
                timeout = Duration::from_millis(parsed);
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    if relay.is_empty() || relay.contains(char::is_whitespace) {
        return Err("--relay must be host:port".to_string());
    }

    let stream = connect(&relay, timeout)?;
    let _ = stream.set_nodelay(true);
    let downlink = stream
        .try_clone()
        .map_err(|error| format!("cannot clone relay socket: {error}"))?;

    // stdin -> relay: a closed stdin means the host is gone, so stop writing.
    let uplink = thread::spawn(move || -> Result<(), String> {
        let stdin = io::stdin();
        let mut reader = BufReader::new(stdin.lock());
        let mut writer = stream;
        let mut line = Vec::new();
        loop {
            line.clear();
            let read = reader
                .read_until(b'\n', &mut line)
                .map_err(|error| format!("cannot read stdin: {error}"))?;
            if read == 0 {
                let _ = writer.shutdown(Shutdown::Write);
                return Ok(());
            }
            writer
                .write_all(&line)
                .and_then(|()| writer.flush())
                .map_err(|error| format!("cannot write relay: {error}"))?;
        }
    });

    // relay -> stdout: forward whole lines so the transport's decoder sees the
    // same chunk boundaries a local peer would produce.
    let mut reader = BufReader::new(downlink);
    let stdout = io::stdout();
    let mut writer = stdout.lock();
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = reader
            .read_until(b'\n', &mut line)
            .map_err(|error| format!("cannot read relay: {error}"))?;
        if read == 0 {
            break;
        }
        writer
            .write_all(&line)
            .and_then(|()| writer.flush())
            .map_err(|error| format!("cannot write stdout: {error}"))?;
    }

    // Relay EOF ends this one-connection process. The host can keep stdin
    // open until it observes our exit, so only join a completed reader.
    if !uplink.is_finished() {
        return Ok(());
    }
    match uplink.join() {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(error),
        Err(_) => Err("uplink thread panicked".to_string()),
    }
}

/// Connect with a bounded retry window: `adb reverse` can lag slightly behind
/// the spawn, and a single refused connect would otherwise kill the session.
fn connect(relay: &str, timeout: Duration) -> Result<TcpStream, String> {
    let deadline = Instant::now() + timeout;
    loop {
        match TcpStream::connect(relay) {
            Ok(stream) => return Ok(stream),
            Err(error) => {
                if Instant::now() >= deadline {
                    return Err(format!("cannot connect to relay {relay}: {error}"));
                }
                thread::sleep(Duration::from_millis(CONNECT_RETRY_MS));
            }
        }
    }
}
