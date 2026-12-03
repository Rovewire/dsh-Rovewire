//! Qualification entry point for the stock Gateway library with a Fake Host.
//! The upstream CLI has no configuration for installing an Executor.

use std::env;
use std::io::{self, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::host::AttemptContext;
use rovewire_gateway::{CoreConfig, DirectMode, EndpointId, Gateway, GatewayConfig, RelayMode};
use rovewire_host_adapter::{
    FakeHost, HostAdapter, NativeEntry, NativeEvent, NativeHost, NativeOutcome, NativeToolCall,
    ToolStatus,
};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::oneshot;
use tokio::task::JoinSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Configuration {
    allowed_peers: Vec<EndpointId>,
    bind_addr: SocketAddr,
    database: PathBuf,
    workspaces: Vec<Workspace>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Workspace {
    id: String,
    root: PathBuf,
    peers: Vec<EndpointId>,
}

struct FixtureHost {
    fake: FakeHost,
    gate: Option<PathBuf>,
}

impl NativeHost for FixtureHost {
    fn start(&mut self, context: &AttemptContext) -> Result<(), CoreError> {
        self.fake.start(context)?;
        if let Some(gate) = self.gate.take() {
            let write = |error: io::Error| CoreError::Storage(error.to_string());
            std::fs::write(gate.join("admitted"), &context.attempt_id).map_err(write)?;
            let deadline = Instant::now() + Duration::from_secs(10);
            while !gate.join("release").exists() {
                if Instant::now() >= deadline {
                    return Err(CoreError::Storage("fixture gate timed out".into()));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        Ok(())
    }

    fn next(&mut self, attempt: &str, after: u64) -> Result<Option<NativeEntry>, CoreError> {
        self.fake.next(attempt, after)
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [path, owned] = args.as_slice() else {
        return Err("usage: rovewire-gateway-fixture CONFIG --owned".into());
    };
    if owned != "--owned" {
        return Err("fixture requires --owned".into());
    }
    let config: Configuration = serde_json::from_reader(std::fs::File::open(path)?)?;
    if !config.bind_addr.ip().is_loopback() {
        return Err("fixture requires a loopback bind address".into());
    }
    let mut authority = Authority::default();
    for peer in &config.allowed_peers {
        authority.add_member(&peer.to_string());
    }
    for workspace in config.workspaces {
        authority.add_workspace(&workspace.id, workspace.root);
        for peer in workspace.peers {
            authority.grant_workspace(&peer.to_string(), &workspace.id);
        }
    }
    let state = config
        .database
        .parent()
        .ok_or("database must have a parent")?;
    let adapter = fixture_adapter(state)?;
    let gateway = Gateway::bind_with_core(
        GatewayConfig {
            allowed_peers: config.allowed_peers.into_iter().collect(),
            relay_mode: RelayMode::Disabled,
            direct: DirectMode::Bind(config.bind_addr),
            ..GatewayConfig::default()
        },
        CoreConfig {
            database: config
                .database
                .to_str()
                .ok_or("invalid database path")?
                .into(),
            authority,
            executor: Some(Box::new(adapter)),
        },
    )
    .await?;
    let handle = gateway.attach();
    let address = serde_json::to_vec(&handle.addr())?;
    {
        let mut stdout = io::stdout().lock();
        stdout.write_all(&(address.len() as u32).to_be_bytes())?;
        stdout.write_all(&address)?;
        stdout.flush()?;
    }
    let mut listeners = JoinSet::new();
    for _ in 0..4 {
        let handle = handle.clone();
        listeners.spawn(async move {
            while !handle.is_closed() {
                let _ = handle.accept().await;
            }
        });
    }
    let (done, wait) = oneshot::channel();
    std::thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
        let _ = done.send(());
    });
    let _ = wait.await;
    gateway.dispose().await?;
    listeners.shutdown().await;
    Ok(())
}

fn fixture_adapter(state: &Path) -> Result<HostAdapter<FixtureHost>, CoreError> {
    let step = "inventory";
    let fake = FakeHost::open(
        state.join("host.sqlite"),
        vec![
            NativeEvent::StepStarted(step.into()),
            NativeEvent::ToolCall(NativeToolCall {
                tool_call_id: "fixture-read".into(),
                step_id: step.into(),
                name: "read_inventory".into(),
                operation: Some("read".into()),
                status: ToolStatus::Completed,
                arguments: Some(json!({"file": "inventory.txt"})),
                result: Some(json!({"text":"alpha.txt\nbeta.txt"})),
            }),
            NativeEvent::Output("Rust Fake Host finished reading the fixture inventory.".into()),
            NativeEvent::StepCompleted(step.into()),
            NativeEvent::Terminal(NativeOutcome::Completed),
        ],
    )?;
    HostAdapter::open(
        state.join("outbox.sqlite"),
        "dsh-fixture",
        FixtureHost {
            fake,
            gate: env::var_os("ROVEWIRE_OWNED_TEST_GATE")
                .map(PathBuf::from)
                .filter(|path| !path.join("release").exists()),
        },
    )
}
