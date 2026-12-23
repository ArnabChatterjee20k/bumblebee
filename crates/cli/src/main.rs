//! The `bumblebee` command.

use std::io::{ErrorKind, IsTerminal};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use anyhow::bail;
use bumblebee_core::{Computer, Error, Store};
use bumblebee_server::discovery::Discovery;
use bumblebee_server::http::{self, Options, PinChoice, Server};
use bumblebee_server::save_folder::{self, Terminal};
use bumblebee_server::{auth, network};
use clap::{Args, Parser, Subcommand};
use qrcode::render::unicode::Dense1x2;
use tokio::net::TcpListener;

const PORT: u16 = 7878;

/// Send files and folders between your devices over your own network.
#[derive(Parser)]
#[command(version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Receive files on this computer and pass files between devices
    Serve(ServeArgs),
    /// Offer files or folders to your other devices
    Send {
        #[arg(required = true)]
        paths: Vec<PathBuf>,
        #[command(flatten)]
        options: ServeArgs,
    },
    /// Only help devices find each other, for hosting on the internet. Stores nothing
    Introduce {
        #[arg(long, default_value_t = PORT)]
        port: u16,
        /// Address to listen on
        #[arg(long, default_value_t = Ipv4Addr::UNSPECIFIED.into())]
        bind: IpAddr,
        /// Take visitors' addresses from X-Forwarded-For. Only behind a proxy that sets it
        #[arg(long)]
        trust_proxy: bool,
    },
}

#[derive(Args)]
struct ServeArgs {
    /// Folder for received files. Without it, `serve` asks the first time and remembers the answer
    #[arg(long)]
    dir: Option<PathBuf>,
    /// Port to listen on; 0 picks a free one [default: 7878]
    #[arg(long)]
    port: Option<u16>,
    /// PIN new devices must enter, for this run only
    #[arg(long, conflicts_with = "no_pin")]
    pin: Option<String>,
    /// Let any device on the network connect, for this run only
    #[arg(long)]
    no_pin: bool,
    /// Name shown to other devices [default: this computer's name]
    #[arg(long)]
    name: Option<String>,
    /// Encrypt with HTTPS. Browsers will warn about the certificate once
    #[arg(long)]
    tls: bool,
    /// Do not announce this server on the network
    #[arg(long)]
    no_discovery: bool,
    /// Do not print the QR code
    #[arg(long)]
    no_qr: bool,
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let runtime = tokio::runtime::Runtime::new().expect("cannot start threads");
    let result = runtime.block_on(async {
        match cli.command {
            Command::Serve(options) => serve(options, &[]).await,
            Command::Send { paths, options } => serve(options, &paths).await,
            Command::Introduce {
                port,
                bind,
                trust_proxy,
            } => introduce(SocketAddr::new(bind, port), trust_proxy).await,
        }
    });
    // A slow disk must not keep us from stopping.
    runtime.shutdown_timeout(Duration::from_secs(1));
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Error: {error:#}");
            ExitCode::FAILURE
        }
    }
}

async fn serve(args: ServeArgs, offered: &[PathBuf]) -> anyhow::Result<()> {
    let pin = match args.pin {
        Some(pin) if auth::check_pin(&pin).is_err() => {
            bail!("a PIN has 4 to 12 characters and no spaces")
        }
        Some(pin) => PinChoice::Given(pin),
        None if args.no_pin => PinChoice::Off,
        None => PinChoice::Kept,
    };
    let sending = !offered.is_empty();
    let on_terminal = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    let chosen_now = args.dir.is_some();
    let Some(dir) = args.dir.map_or_else(
        || ask_for_folder(on_terminal && !sending),
        |dir| Ok(Some(dir)),
    )?
    else {
        return Ok(());
    };
    let store = open_store(&dir)?;
    let save_dir = store.save_dir().to_path_buf();
    let private_dir = save_dir.join(".bumblebee");
    let computer = open_computer(&private_dir)?;
    computer.take_over(&store)?;
    if on_terminal && !sending {
        save_folder::remember(&save_dir)
            .unwrap_or_else(|e| eprintln!("The folder will be asked for again next time: {e}"));
    }
    let offer = match offered {
        [] => None,
        paths => Some(store.offer(paths)?),
    };

    let any = |port| SocketAddr::from((Ipv4Addr::UNSPECIFIED, port));
    let listener = match (
        args.port,
        TcpListener::bind(any(args.port.unwrap_or(PORT))).await,
    ) {
        // Sending is a quick thing, so it makes do with another port.
        (None, Err(e)) if e.kind() == ErrorKind::AddrInUse && sending => listen(any(0)).await?,
        (_, Ok(listener)) => listener,
        (port, Err(e)) => return Err(cannot_listen(e, port.unwrap_or(PORT))),
    };
    let port = listener.local_addr()?.port();
    let tls = match args.tls {
        true => Some(network::tls(&computer, &private_dir)?),
        false => None,
    };
    let name = args.name.unwrap_or_else(network::computer_name);
    let discovery = match args.no_discovery {
        true => None,
        false => Discovery::start(&name, port, args.tls)
            .inspect_err(|e| eprintln!("Other computers will not find this one by themselves: {e}"))
            .ok(),
    };
    let options = Options {
        name,
        port,
        pin,
        tls: args.tls,
        discovery,
    };
    let server = Server::new(store, computer, options)?;

    let link = &server.join_links()[0];
    println!("\nbumblebee is ready.\n");
    println!("  On this computer:   {}", server.owner_link());
    println!("  On another device:  {link}");
    if !args.no_qr {
        println!("\n{}\n", terminal_qr(link)?);
    }
    match server.pin()? {
        Some(pin) => println!("  PIN:                {pin}"),
        None => println!("  PIN:                off, anyone on this network can connect"),
    }
    let hint = if chosen_now {
        ""
    } else {
        "  (change with --dir)"
    };
    println!("  Files are saved in: {}{hint}", save_dir.display());
    if let Some((transfer, skipped)) = offer {
        let files = if transfer.files == 1 { "file" } else { "files" };
        println!(
            "  Offering:           {} ({} {files})",
            transfer.label, transfer.files
        );
        for path in skipped {
            println!("  Skipped:            {path}");
        }
    }
    println!("\nPress Ctrl-C to stop.");

    network::serve(listener, tls, server.clone().routes(), stop_signal()).await?;
    server.leave_network();
    Ok(())
}

/// The folder from last time, or the answer to a question if someone is there to answer.
fn ask_for_folder(can_ask: bool) -> anyhow::Result<Option<PathBuf>> {
    let (mut input, mut output) = (std::io::stdin().lock(), std::io::stdout());
    let terminal = can_ask.then_some(Terminal {
        input: &mut input,
        output: &mut output,
    });
    let home = std::env::home_dir();
    save_folder::choose(save_folder::remembered(), home.as_deref(), terminal)
}

async fn introduce(address: SocketAddr, trust_proxy: bool) -> anyhow::Result<()> {
    let listener = listen(address).await?;
    println!(
        "bumblebee introduces devices on http://{}",
        listener.local_addr()?
    );
    println!("Press Ctrl-C to stop.");
    let routes = http::introducer_routes(trust_proxy);
    network::serve(listener, None, routes, stop_signal()).await?;
    Ok(())
}

fn open_store(dir: &Path) -> anyhow::Result<Store> {
    Store::open(dir).map_err(|error| match error {
        Error::AlreadyRunning(_) => {
            anyhow::anyhow!("{error}.\nStop it first, or use another folder with --dir.")
        }
        error => anyhow::Error::new(error).context(format!("cannot use {}", dir.display())),
    })
}

/// The PIN and the connected devices. They stay the same when another save folder is chosen.
fn open_computer(private_dir: &Path) -> anyhow::Result<Computer> {
    let opened = match save_folder::config_folder() {
        Some(folder) => Computer::open(&folder).map_err(|error| (folder, error)),
        None => return Ok(Computer::open(private_dir)?),
    };
    match opened {
        // A service may only be allowed to write to its save folder.
        Err((folder, Error::Io(error))) => {
            eprintln!(
                "The PIN and connected devices are kept in the save folder, because {} cannot be used: {error}",
                folder.display()
            );
            Ok(Computer::open(private_dir)?)
        }
        Err((folder, error)) => {
            Err(anyhow::Error::new(error).context(format!("cannot use {}", folder.display())))
        }
        Ok(computer) => Ok(computer),
    }
}

async fn listen(address: SocketAddr) -> anyhow::Result<TcpListener> {
    TcpListener::bind(address)
        .await
        .map_err(|e| cannot_listen(e, address.port()))
}

fn cannot_listen(error: std::io::Error, port: u16) -> anyhow::Error {
    match error.kind() {
        ErrorKind::AddrInUse => anyhow::anyhow!(
            "port {port} is in use, maybe by another bumblebee. Choose another with --port, or --port 0 for any free one"
        ),
        _ => anyhow::Error::new(error).context(format!("cannot listen on port {port}")),
    }
}

fn terminal_qr(link: &str) -> std::io::Result<String> {
    let code = http::qr_code(link)?;
    // Terminals are mostly dark, and scanners want dark modules on a light ground.
    Ok(code
        .render::<Dense1x2>()
        .dark_color(Dense1x2::Light)
        .light_color(Dense1x2::Dark)
        .build())
}

/// Ctrl-C, or being told to stop by the system.
async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
