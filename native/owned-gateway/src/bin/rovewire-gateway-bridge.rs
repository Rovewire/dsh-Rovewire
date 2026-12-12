use std::env;
use std::fs::{File, OpenOptions};
use std::io::{self, Read};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use iroh::Endpoint;
use iroh::endpoint::{Connection, presets};
use rovewire_gateway::{ALPN, EndpointAddr, RelayMode, SecretKey};
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const HELLO_LIMIT: usize = 16 * 1024;
const REQUEST_LIMIT: usize = 64 * 1024;
const REPLY_LIMIT: usize = 8 * 1024 * 1024;
const STARTUP: Duration = Duration::from_secs(8);
const SHUTDOWN: Duration = Duration::from_secs(5);

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    match args.as_slice() {
        [prepare, state, workspace] if prepare == "prepare" => prepare_loopback(
            Path::new(state),
            workspace.to_str().ok_or("invalid workspace ID")?,
        ),
        [gateway, config, key] => run(Path::new(gateway), Path::new(config), Path::new(key)).await,
        _ => Err(
            "usage: rovewire-gateway-bridge GATEWAY CONFIG REQUESTER_KEY | prepare STATE WORKSPACE"
                .into(),
        ),
    }
}

fn prepare_loopback(state: &Path, workspace: &str) -> Result<()> {
    std::fs::create_dir_all(state)?;
    let state = state.canonicalize()?;
    let root = state.join("workspace");
    std::fs::create_dir_all(&root)?;
    let key_path = state.join("requester.json");
    let key = match File::open(&key_path) {
        Ok(file) => serde_json::from_reader(file)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let key = SecretKey::generate();
            write_new(&key_path, &key)?;
            key
        }
        Err(error) => return Err(error.into()),
    };
    let config = state.join("gateway.json");
    if !config.exists() {
        let id = key.public();
        write_new(
            &config,
            &json!({
                "allowed_peers": [id],
                "secret_key": SecretKey::generate(),
                "bind_addr": "127.0.0.1:0",
                "database": state.join("core.sqlite"),
                "workspaces": [{ "id": workspace, "root": root, "peers": [id] }],
            }),
        )?;
    }
    println!("{}", key.public());
    Ok(())
}

fn write_new(path: &Path, value: &impl serde::Serialize) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    // On Windows the private test directory supplies the inherited ACL.
    let file = options.open(path)?;
    serde_json::to_writer(file, value)?;
    Ok(())
}

async fn run(gateway: &Path, config: &Path, key: &Path) -> Result<()> {
    let secret = serde_json::from_reader(File::open(key)?)?;
    let mut child = Command::new(gateway)
        .arg(config)
        .arg("--owned")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let child_pid = child.id().ok_or("missing Gateway pid")?;
    // Child::wait closes any stdin still stored on Child before it polls.
    let gateway_stdin = child.stdin.take().ok_or("missing Gateway stdin")?;
    let mut gateway_stdout = child.stdout.take().ok_or("missing Gateway stdout")?;
    let (mut requests, eof) = stdin_frames();
    let result = tokio::select! {
        biased;
        eof = eof => eof?,
        exited = child.wait() => Err(format!("Gateway {child_pid} exited: {}", exited?).into()),
        result = async {
            let (address, endpoint, connection) = timeout(STARTUP, async {
                let address: EndpointAddr = serde_json::from_slice(&read_frame(&mut gateway_stdout, HELLO_LIMIT).await?)?;
                let endpoint = Endpoint::builder(presets::Minimal)
                    .secret_key(secret)
                    .clear_ip_transports()
                    .bind_addr("127.0.0.1:0".parse::<std::net::SocketAddr>()?)?
                    .relay_mode(RelayMode::Disabled)
                    .bind()
                    .await?;
                let connection = endpoint.connect(address.clone(), ALPN).await?;
                Ok::<_, Box<dyn std::error::Error + Send + Sync>>((address, endpoint, connection))
            }).await??;
            eprintln!("Owned Gateway pid={child_pid}");
            let mut stdout = tokio::io::stdout();
            let readiness = serde_json::to_vec(&json!({ "address": address.id.to_string(), "identity": endpoint.id().to_string() }))?;
            write_frame(&mut stdout, &readiness).await?;
            relay(&connection, &mut requests, &mut stdout).await
        } => result,
    };
    // Closing the link discards the reply. Closing Gateway stdin lets Core drain
    // work it already admitted, including HostAdapter ingress, before we reap it.
    drop(gateway_stdin);
    match timeout(SHUTDOWN, child.wait()).await {
        Ok(Ok(status)) if status.success() => result,
        Ok(status) => {
            result.and_then(|()| Err(format!("Gateway {child_pid} exited: {}", status?).into()))
        }
        Err(_) => {
            child.kill().await?;
            Err(format!("Gateway {child_pid} exceeded shutdown grace and was reaped").into())
        }
    }
}

fn stdin_frames() -> (mpsc::Receiver<Vec<u8>>, oneshot::Receiver<Result<()>>) {
    let (frames, requests) = mpsc::channel(8);
    let (done, eof) = oneshot::channel();
    std::thread::spawn(move || {
        let result = (|| {
            let mut stdin = io::stdin().lock();
            let mut length = [0; 4];
            while stdin.read(&mut length[..1])? != 0 {
                stdin.read_exact(&mut length[1..])?;
                let mut frame = vec![0; frame_size(length, REQUEST_LIMIT)?];
                stdin.read_exact(&mut frame)?;
                if frames.blocking_send(frame).is_err() {
                    break;
                }
            }
            Ok(())
        })();
        let _ = done.send(result);
    });
    (requests, eof)
}

async fn relay(
    conn: &Connection,
    requests: &mut mpsc::Receiver<Vec<u8>>,
    stdout: &mut (impl AsyncWrite + Unpin),
) -> Result<()> {
    let mut hello = true;
    while let Some(request) = requests.recv().await {
        let reply_limit = if hello { HELLO_LIMIT } else { REPLY_LIMIT };
        if hello && request.len() > HELLO_LIMIT {
            return Err("Hello exceeds frame limit".into());
        }
        let (mut send, mut receive) = conn.open_bi().await?;
        write_frame(&mut send, &request).await?;
        send.finish()?;
        let reply = read_frame(&mut receive, reply_limit).await?;
        if receive.read(&mut [0]).await?.is_some() {
            return Err("trailing Native API reply data".into());
        }
        write_frame(stdout, &reply).await?;
        hello = false;
    }
    Ok(())
}

fn frame_size(length: [u8; 4], limit: usize) -> io::Result<usize> {
    let size = u32::from_be_bytes(length) as usize;
    if size > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame exceeds byte limit",
        ));
    }
    Ok(size)
}

async fn read_frame(reader: &mut (impl AsyncRead + Unpin), limit: usize) -> io::Result<Vec<u8>> {
    let mut length = [0; 4];
    reader.read_exact(&mut length).await?;
    let mut body = vec![0; frame_size(length, limit)?];
    reader.read_exact(&mut body).await?;
    Ok(body)
}

async fn write_frame(writer: &mut (impl AsyncWrite + Unpin), body: &[u8]) -> io::Result<()> {
    writer.write_all(&(body.len() as u32).to_be_bytes()).await?;
    writer.write_all(body).await?;
    writer.flush().await
}
