//! The `bumblebee` command.

use std::io::{ErrorKind, IsTerminal};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use anyhow::bail;
use bumblebee_core::{Computer, Error, Store};
use bumblebee_server::control::News;
use bumblebee_server::discovery::Discovery;
use bumblebee_server::event::{Event, tidy};
use bumblebee_server::http::{self, Invitation, Options, PinChoice, Server};
use bumblebee_server::save_folder::{self, Terminal};
use bumblebee_server::screen::{Screen, Start};
use bumblebee_server::{auth, control, network};
use clap::{Args, Parser, Subcommand};
use tokio::net::TcpListener;
use tokio::sync::broadcast::{Receiver, error::RecvError};

const PORT: u16 = 7878;
/// Open pages ask every 1.5 seconds. Before it stops, they learn that the last file is complete.
const LAST_LOOK: Duration = Duration::from_secs(3);

/// The memory allocator of musl halves the speed of downloads.
#[cfg(target_env = "musl")]
#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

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
    /// Offer files or folders to your other devices, through a bumblebee that is already running if there is one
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
            Command::Send { paths, options } => {
                for path in &paths {
                    if let Ok(false) = path.try_exists() {
                        bail!("There is no file or folder called {}.", path.display());
                    }
                }
                serve(options, &paths).await
            }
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
    let pin = match &args.pin {
        Some(pin) if auth::check_pin(pin).is_err() => {
            bail!("a PIN has 4 to 12 characters and no spaces")
        }
        Some(pin) => PinChoice::Given(pin.clone()),
        None if args.no_pin => PinChoice::Off,
        None => PinChoice::Kept,
    };
    let sending = !offered.is_empty();
    let on_terminal = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    let chosen_now = args.dir.is_some();
    let Some(dir) = args.dir.clone().map_or_else(
        || ask_for_folder(on_terminal && !sending),
        |dir| Ok(Some(dir)),
    )?
    else {
        return Ok(());
    };
    let store = match Store::open(&dir) {
        Err(Error::AlreadyRunning(_)) if sending => match hand_over(&args, &dir, offered).await? {
            Handed::Finished => return Ok(()),
            Handed::Free(store) => *store,
        },
        opened => opened.map_err(|error| cannot_open(error, &dir))?,
    };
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
        paths => Some(http::offer(&store, paths)?),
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

    // Before the first line, so `send` works as soon as this says it is ready.
    let _control = control::listen(server.clone(), &save_dir)
        .await
        .inspect_err(|e| eprintln!("`bumblebee send` cannot use this bumblebee: {e}"));

    let hint = if chosen_now {
        ""
    } else {
        "  (change with --dir)"
    };
    let start = Start {
        title: "bumblebee is ready.".into(),
        saved_in: Some(format!("{}{hint}", save_dir.display())),
        offer,
        unused: Vec::new(),
        how_to_stop: match sending {
            true => "It says below when someone has downloaded your files. Press Ctrl-C to stop.",
            false => "Press Ctrl-C to stop.",
        },
    };
    let screen = Screen::new(!args.no_qr);
    let events = server.events();
    let invitation = server.invitation()?;
    screen.start(&invitation, &start);

    // On its own thread, because a terminal can hold up whoever writes to it.
    let (over, nothing_left) = tokio::sync::oneshot::channel();
    let watched = server.clone();
    std::thread::spawn(move || {
        report(&screen, &watched, events, invitation, sending);
        let _ = over.send(());
    });
    let stop = async {
        tokio::select! {
            () = stop_signal() => {}
            _ = nothing_left => {}
        }
    };
    network::serve(listener, tls, server.clone().routes(), stop).await;
    server.leave_network();
    Ok(())
}

/// Says which uploads are not complete, or `when_all_are`, and that it stops.
fn say_goodbye(screen: &Screen, server: &Server, when_all_are: &str) {
    let unfinished = server.unfinished().unwrap_or_default();
    for upload in &unfinished {
        screen.line(upload);
    }
    let why = match unfinished.is_empty() {
        true => when_all_are,
        false => "Nothing is offered any more",
    };
    screen.line(&format!("{why}, so bumblebee stops"));
}

/// Shows what happens. When `sending`, returns once nothing is offered any more and no transfer is
/// running.
fn report(
    screen: &Screen,
    server: &Server,
    mut events: Receiver<Event>,
    mut shown: Invitation,
    sending: bool,
) {
    let mut stops_when_idle = false;
    loop {
        if stops_when_idle && events.is_empty() {
            if server.is_busy() {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
            say_goodbye(screen, server, "All transfers are finished");
            std::thread::sleep(LAST_LOOK);
            return;
        }
        let event = match events.blocking_recv() {
            // After missing some, this is the one that matters.
            Err(RecvError::Lagged(_)) => Event::InvitationChanged,
            Err(RecvError::Closed) => return,
            Ok(event) => event,
        };
        if matches!(event, Event::InvitationChanged) {
            if let Ok(invitation) = server.invitation()
                && invitation != shown
            {
                screen.invitation_changed(&invitation);
                shown = invitation;
            }
            continue;
        }
        screen.line(&event);
        if matches!(event, Event::Offered { .. }) {
            stops_when_idle = false;
        }
        if sending && matches!(event, Event::Removed { .. } | Event::Withdrawn { .. }) {
            match server.offered() {
                Ok(left) if left.is_empty() && server.is_busy() => {
                    stops_when_idle = true;
                    screen.line(
                        &"Nothing is offered any more. bumblebee stops when the running transfers are finished",
                    );
                }
                Ok(left) if left.is_empty() => {
                    say_goodbye(screen, server, "Nothing is offered any more");
                    return;
                }
                Ok(left) => screen.line(&format!("Still offered: {}", tidy(&left.join(", ")))),
                Err(_) => {}
            }
        }
    }
}

enum Handed {
    /// Someone else offered the files until now.
    Finished,
    /// The other bumblebee stopped just now, so this one can do it.
    Free(Box<Store>),
}

/// Has the bumblebee that already runs for this folder offer the files, until Ctrl-C.
async fn hand_over(args: &ServeArgs, dir: &Path, offered: &[PathBuf]) -> anyhow::Result<Handed> {
    // It may be starting or stopping right now.
    let give_up = Instant::now() + Duration::from_secs(4);
    let mut handed = loop {
        if let Some(handed) = control::hand_over(dir, offered, args.tls).await? {
            break handed;
        }
        match Store::open(dir) {
            Ok(store) => return Ok(Handed::Free(Box::new(store))),
            Err(Error::AlreadyRunning(_)) if Instant::now() < give_up => {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Err(error) => return Err(cannot_open(error, dir)),
        }
    };
    let unused = [
        ("--port", args.port.is_some()),
        ("--pin", args.pin.is_some()),
        ("--no-pin", args.no_pin),
        ("--name", args.name.is_some()),
        ("--no-discovery", args.no_discovery),
    ];
    let folder = std::path::absolute(dir)?;
    let start = Start {
        title: format!(
            "bumblebee is already running for {}, and offers your files.",
            folder.display()
        ),
        saved_in: None,
        offer: Some(handed.offer.clone()),
        unused: unused
            .into_iter()
            .filter_map(|(option, given)| given.then_some(option))
            .collect(),
        how_to_stop: "It says below when someone has downloaded them. Press Ctrl-C to stop offering them.",
    };
    let screen = Screen::new(!args.no_qr);
    screen.start(&handed.invitation, &start);
    let mut stop = pin!(stop_signal());
    loop {
        let news = tokio::select! {
            () = &mut stop => return Ok(Handed::Finished),
            news = handed.news() => news,
        };
        match news {
            Some(News::Line(line)) => screen.line(&line),
            Some(News::InvitationChanged(invitation)) => screen.invitation_changed(&invitation),
            Some(News::Removed(line)) => {
                screen.line(&line);
                return Ok(Handed::Finished);
            }
            None => bail!("the other bumblebee stopped, so your files are no longer offered"),
        }
    }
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
    let port = listener.local_addr()?.port();
    println!("\nbumblebee introduces devices to each other, and never sees their files.\n");
    let everywhere = address.ip().is_unspecified();
    if everywhere || address.ip().is_loopback() {
        let here = match everywhere {
            true => Ipv4Addr::LOCALHOST.into(),
            false => address.ip(),
        };
        println!(
            "  On this computer:   http://{}",
            SocketAddr::new(here, port)
        );
    }
    let others = match everywhere {
        // Only the likeliest, as in `serve`: others can be networks inside this computer, such as
        // Docker's.
        true => network::local_addresses()
            .into_iter()
            .take(1)
            .map(IpAddr::V4)
            .collect(),
        false => vec![address.ip()],
    };
    for other in others.into_iter().filter(|other| !other.is_loopback()) {
        println!(
            "  On another device:  http://{}",
            SocketAddr::new(other, port)
        );
    }
    let reach = match address.ip().is_loopback() {
        true => {
            "This address works only on this computer. For other devices, leave out --bind, or put a proxy with https in front."
        }
        false => {
            "These addresses work in your own network. For devices elsewhere, it needs a public address with https."
        }
    };
    println!("\n{reach}");
    println!("See https://github.com/ArnabChatterjee20k/bumblebee/blob/main/docs/hosting.md");
    println!("\nPress Ctrl-C to stop.");
    let routes = http::introducer_routes(trust_proxy);
    network::serve(listener, None, routes, stop_signal()).await;
    Ok(())
}

fn cannot_open(error: Error, dir: &Path) -> anyhow::Error {
    match error {
        Error::AlreadyRunning(_) => {
            anyhow::anyhow!("{error}.\nStop it first, or use another folder with --dir.")
        }
        Error::Io(error) => anyhow::anyhow!(
            "{}. Choose another folder with --dir",
            save_folder::explain(dir, &error)
        ),
        error => anyhow::Error::new(error).context(format!("cannot use {}", dir.display())),
    }
}

/// The PIN and the connected devices. They stay the same when another save folder is chosen.
fn open_computer(private_dir: &Path) -> anyhow::Result<Computer> {
    let opened = match save_folder::settings() {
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
