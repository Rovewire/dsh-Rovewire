use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(3);
const POLL: Duration = Duration::from_millis(10);
const REQUEST: &[u8] = b"{\"request\":1}\n";
const REPLY: &[u8] = b"{\"response\":1}\n";

struct Probe(Child);

impl Drop for Probe {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Probe {
    fn start() -> (Self, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let child = Command::new(env!("CARGO_BIN_EXE_relay-probe"))
            .arg("--relay")
            .arg(listener.local_addr().unwrap().to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut probe = Self(child);
        let deadline = Instant::now() + TIMEOUT;
        let mut socket = loop {
            match listener.accept() {
                Ok((socket, _)) => break socket,
                Err(err) if err.kind() == ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "probe did not connect");
                    thread::sleep(POLL);
                }
                Err(err) => panic!("accept failed: {err}"),
            }
        };
        socket.set_read_timeout(Some(TIMEOUT)).unwrap();
        socket.set_write_timeout(Some(TIMEOUT)).unwrap();
        probe.0.stdin.as_mut().unwrap().write_all(REQUEST).unwrap();
        let mut frame = [0; REQUEST.len()];
        socket.read_exact(&mut frame).unwrap();
        assert_eq!(frame, REQUEST);
        (probe, socket)
    }

    fn expect_final_reply(mut self) {
        // Child::wait would close stdin, hiding a probe blocked on the host.
        let deadline = Instant::now() + TIMEOUT;
        loop {
            if let Some(status) = self.0.try_wait().unwrap() {
                assert!(status.success(), "probe exited with {status}");
                break;
            }
            assert!(Instant::now() < deadline, "probe did not exit on relay EOF");
            thread::sleep(POLL);
        }
        let mut output = Vec::new();
        self.0
            .stdout
            .take()
            .unwrap()
            .read_to_end(&mut output)
            .unwrap();
        assert_eq!(output, REPLY);
    }
}

#[test]
fn relay_eof_ends_the_probe_while_host_stdin_is_open() {
    let (probe, mut relay) = Probe::start();
    relay.write_all(REPLY).unwrap();
    relay.shutdown(Shutdown::Write).unwrap();
    probe.expect_final_reply();
}

#[test]
fn host_eof_half_closes_the_request_stream_and_drains_the_reply() {
    let (mut probe, mut relay) = Probe::start();
    drop(probe.0.stdin.take());
    assert_eq!(relay.read(&mut [0]).unwrap(), 0);
    relay.write_all(REPLY).unwrap();
    relay.shutdown(Shutdown::Write).unwrap();
    probe.expect_final_reply();
}
