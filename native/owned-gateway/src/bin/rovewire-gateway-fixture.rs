//! Qualification entry point for the stock Gateway library with either a Fake
//! Host (default) or the real local Pi host runtime.
//!
//! The upstream CLI has no configuration for installing an Executor, so this
//! fixture constructs the stock `Gateway` directly. When `ROVEWIRE_PI_HOST`
//! names a JSON file the Pi host runtime is installed instead of the FakeHost
//! executor, so submissions are driven through the real Node adapter.

use std::env;
use std::fs::File;
use std::io::{self, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use rovewire_core::CoreError;
use rovewire_core::authority::Authority;
use rovewire_core::executor::Executor;
use rovewire_core::host::AttemptContext;
use rovewire_gateway::{
    CoreConfig, DirectMode, DshHost, EndpointId, Gateway, GatewayConfig, HostRuntime,
    PiHostConfiguration, PiHostSettings, PiHostSupervisor, RelayMode, SecretKey,
};
use rovewire_host_adapter::{
    FakeHost, HostAdapter, NativeEntry, NativeEvent, NativeHost, NativeOutcome, NativeToolCall,
    ToolStatus,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tokio::task::JoinSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Configuration {
    secret_key: Option<SecretKey>,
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
    let config: Configuration = serde_json::from_reader(File::open(path)?)?;
    if !config.bind_addr.ip().is_loopback() {
        return Err("fixture requires a loopback bind address".into());
    }
    let mut authority = Authority::default();
    for peer in &config.allowed_peers {
        authority.add_member(&peer.to_string());
    }
    for workspace in &config.workspaces {
        authority.add_workspace(&workspace.id, workspace.root.clone());
        for peer in &workspace.peers {
            authority.grant_workspace(&peer.to_string(), &workspace.id);
        }
    }
    // The optional Pi host runtime replaces the FakeHost executor. Its grants
    // are derived from the fixture's own allowed peers and workspace roots so the
    // DSH endpoint receives exactly the authority the scenario intends.
    let pi_settings = load_pi_host(&config)?;
    let host_runtime = match &pi_settings {
        Some(settings) => Some(HostRuntime::new(Arc::new(settings.clone()))?),
        None => None,
    };
    // Host-bound Sessions reuse the canonical log/detail stores, so their
    // workspace roots and peer unions must also be in the local authority.
    if let Some(settings) = &pi_settings {
        for (workspace_id, root, peers) in settings.workspace_peers() {
            authority.add_workspace(&workspace_id, root);
            for peer in peers {
                authority.grant_workspace(&peer.to_string(), &workspace_id);
            }
        }
    }
    let state = config
        .database
        .parent()
        .ok_or("database must have a parent")?
        .to_path_buf();
    let executor: Box<dyn Executor> = match &host_runtime {
        Some(runtime) => runtime.executor(),
        None => Box::new(fixture_adapter(&state)?),
    };
    let gateway = Gateway::bind_with_core(
        GatewayConfig {
            secret_key: config.secret_key,
            allowed_peers: config.allowed_peers.iter().copied().collect(),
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
            executor: Some(executor),
        },
    )
    .await?;
    // Installing the runtime makes the Gateway both accept and offer the
    // optional host_session_v1 capability. Absent a runtime the stock Hello
    // offer applies and every gated host operation is unsupported.
    let gateway = match host_runtime {
        Some(runtime) => gateway.with_host_session(runtime).await?,
        None => gateway,
    };
    let gateway = match env::var("ROVEWIRE_R2_BRIDGES").as_deref() {
        Ok("pi") => gateway.with_r2(&state.join("sessions-r2.db"), false, true)?,
        Ok(mode @ ("dsh" | "dsh,pi")) => {
            let token = std::fs::read_to_string(state.join("dsh-token"))?;
            let grants = config
                .workspaces
                .iter()
                .map(|w| (w.id.clone(), w.peers.iter().copied().collect()))
                .collect();
            let bridge = DshHost::new(
                env::var("ROVEWIRE_TEST_DSH_ADDRESS")?.parse()?,
                token,
                grants,
            )?;
            gateway.with_dsh_host(bridge)?.with_r2(
                &state.join("sessions-r2.db"),
                true,
                mode == "dsh,pi",
            )?
        }
        Ok(_) => return Err("invalid session fixture selection".into()),
        Err(_) => gateway,
    };
    // The supervisor owns adapter lifecycle in spawn mode and reachability
    // monitoring in attach mode; handlers call the bridge directly either way.
    let pi_supervisor = match pi_settings {
        Some(settings) => Some(PiHostSupervisor::start(settings).await?),
        None => None,
    };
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
    listeners.shutdown().await;
    if let Some(supervisor) = pi_supervisor {
        supervisor.dispose().await?;
    }
    gateway.dispose().await?;
    Ok(())
}

/// Read the optional `pi_host` connection block and inject the workspace grants
/// derived from the fixture configuration. Grants follow
/// `ROVEWIRE_PI_HOST_GRANTS`: `enabled` (default) grants read/continue/create,
/// `continue-only` withholds create so `host_create_session` is refused.
fn load_pi_host(
    config: &Configuration,
) -> Result<Option<PiHostSettings>, Box<dyn std::error::Error>> {
    let Some(path) = env::var_os("ROVEWIRE_PI_HOST") else {
        return Ok(None);
    };
    let path = PathBuf::from(path);
    let mut value: Value = serde_json::from_reader(File::open(&path)?)?;
    let grants = env::var("ROVEWIRE_PI_HOST_GRANTS").unwrap_or_else(|_| "enabled".into());
    let create_allowed = grants != "continue-only";
    let Value::Object(object) = &mut value else {
        return Err("ROVEWIRE_PI_HOST must be a JSON object".into());
    };
    let mut workspaces = serde_json::Map::new();
    for workspace in &config.workspaces {
        let peers: Vec<EndpointId> = if workspace.peers.is_empty() {
            config.allowed_peers.clone()
        } else {
            workspace.peers.clone()
        };
        let granted: Vec<String> = peers.iter().map(ToString::to_string).collect();
        let create: Vec<String> = if create_allowed {
            granted.clone()
        } else {
            Vec::new()
        };
        workspaces.insert(
            workspace.id.clone(),
            json!({
                "root": workspace.root.to_string_lossy(),
                "title": workspace.id,
                "read_peers": granted.clone(),
                "continue_peers": granted,
                "create_peers": create,
            }),
        );
    }
    object.insert("workspaces".into(), Value::Object(workspaces));
    object.entry("enabled").or_insert(Value::Bool(true));
    let configuration: PiHostConfiguration = serde_json::from_value(value)?;
    let dir = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    Ok(configuration.activate(dir)?)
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
