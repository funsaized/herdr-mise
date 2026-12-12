use std::time::Duration;

use herdr_mise_server::{
    adapter::{self, Normalizer},
    discovery,
    feed::Feed,
    protocol::SourceStatus,
    runtime::{self, Command, Mode},
    service, tui,
};
use time::{format_description::well_known::Rfc3339, UtcDateTime};
use tokio_util::sync::CancellationToken;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    match runtime::parse_command(std::env::args().skip(1))? {
        Command::Help => println!("{}", runtime::HELP),
        Command::Version => println!("herdr-mise {}", env!("CARGO_PKG_VERSION")),
        Command::Diagnostic => tokio::runtime::Runtime::new()?.block_on(diagnostic())?,
        Command::Run(mode) => tokio::runtime::Runtime::new()?.block_on(run(mode))?,
    }
    Ok(())
}

async fn diagnostic() -> Result<(), Box<dyn std::error::Error>> {
    let port = runtime::parse_http_port_env(std::env::var("HERDR_MISE_PORT"))?;
    let status =
        match adapter::fetch_snapshot(&discovery::discover_socket(), Duration::from_secs(2))
            .await
            .and_then(|snapshot| {
                let received_at = UtcDateTime::now()
                    .format(&Rfc3339)
                    .expect("current UTC time must format as RFC 3339");
                Normalizer::default().normalize_snapshot_value(snapshot, &received_at)
            }) {
            Ok(_) => SourceStatus::Connected,
            Err(error) => error.source_status(),
        };
    let protocols = adapter::supported_protocols()
        .into_iter()
        .map(|protocol| protocol.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let status = serde_json::to_string(&status)?;

    println!("version={}", env!("CARGO_PKG_VERSION"));
    println!("supported_protocols={protocols}");
    println!("source_status={}", status.trim_matches('"'));
    println!("http_address=http://{}", runtime::http_address(port));
    Ok(())
}

async fn run(mode: Mode) -> Result<(), Box<dyn std::error::Error>> {
    let http_address = runtime::http_address(runtime::parse_http_port_env(std::env::var(
        "HERDR_MISE_PORT",
    ))?);
    let extra_origins = match std::env::var("HERDR_MISE_EXTRA_ORIGINS") {
        Ok(value) => service::parse_extra_origins(&value)
            .map_err(|error| format!("HERDR_MISE_EXTRA_ORIGINS: {error}"))?,
        Err(_) => Vec::new(),
    };
    if !extra_origins.is_empty() {
        eprintln!(
            "herdr-mise: /ws additionally accepts browser origins: {}",
            extra_origins.join(", ")
        );
    }

    let shutdown = CancellationToken::new();
    let _cancel_on_exit = shutdown.clone().drop_guard();
    let feed = Feed::start(
        discovery::discover_socket(),
        Duration::from_secs(2),
        shutdown.clone(),
    )
    .await;
    let listener = match tokio::net::TcpListener::bind(http_address).await {
        Ok(listener) => listener,
        Err(error) if mode == Mode::Tui => {
            let reason = if error.kind() == std::io::ErrorKind::AddrInUse {
                "busy"
            } else {
                "off"
            };
            let warning = format!(":{} {reason}", http_address.port());
            tui::run(feed, shutdown, Some(&warning)).await?;
            return Ok(());
        }
        Err(error) => return Err(format!("HTTP unavailable at {http_address}: {error}").into()),
    };
    eprintln!("herdr-mise listening on http://{http_address}");
    let server = runtime::serve_http(listener, feed.clone(), extra_origins, shutdown.clone());
    if mode == Mode::Http {
        tokio::spawn(async move {
            let _ = tokio::signal::ctrl_c().await;
            shutdown.cancel();
        });
        server.await?;
        return Ok(());
    }

    // Keep serving while a terminal draw blocks. Whichever side exits first,
    // await the HTTP task exactly once and preserve both failures on shutdown.
    let http = runtime::finish_http_task(tokio::spawn(server));
    tokio::pin!(http);
    let terminal = tokio::select! {
        result = tui::run(feed,shutdown.clone(),None) => result,
        result = &mut http => {
            result?;
            return Err("HTTP server stopped before TUI shutdown".into());
        }
    };
    shutdown.cancel();
    match (terminal, http.await) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(error), Ok(())) | (Ok(()), Err(error)) => Err(error.into()),
        (Err(tui), Err(http)) => Err(format!("TUI failed ({tui}). HTTP failed ({http})").into()),
    }
}
