//! Runs the real program and talks to it like the web app does.

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use bumblebee_core::chunk::{self, CHUNK_SIZE};
use reqwest::{Method, RequestBuilder, Response, StatusCode};
use serde_json::{Value, json};
use tempfile::TempDir;

pub struct Server {
    child: Child,
    pub url: String,
    pub owner_token: String,
    pub join_token: String,
    pub pin: Option<String>,
    pub output: Vec<String>,
    later: Receiver<String>,
}

pub struct Device {
    http: reqwest::Client,
    url: String,
    pub id: String,
}

pub fn command(arguments: &[&str]) -> Command {
    let save_dir = arguments.iter().position(|a| *a == "--dir");
    let config = match save_dir {
        Some(at) => Path::new(arguments[at + 1]).join(".bumblebee/config"),
        None => env!("CARGO_TARGET_TMPDIR").into(),
    };
    let mut command = Command::new(env!("CARGO_BIN_EXE_bumblebee"));
    command
        // Tests must not depend on, or change, what the person running them chose. Those with
        // different save folders do not share a PIN and devices either.
        .env("BUMBLEBEE_CONFIG_DIR", config)
        .args(arguments)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

impl Server {
    pub fn start(dir: &Path) -> Self {
        Self::run(&["serve", "--dir", dir.to_str().unwrap()])
    }

    /// One of several on the same computer, which has its own things in `config`.
    pub fn start_on(config: &Path, dir: &Path, more: &[&str]) -> Self {
        let arguments = [&["serve", "--dir", dir.to_str().unwrap()], more].concat();
        Self::launch(&arguments, |command| {
            command.env("BUMBLEBEE_CONFIG_DIR", config);
        })
    }

    /// Starts it on a free port and waits until it says it is ready.
    pub fn run(arguments: &[&str]) -> Self {
        Self::launch(arguments, |_| {})
    }

    pub fn launch(arguments: &[&str], change: impl FnOnce(&mut Command)) -> Self {
        let quiet: &[&str] = match arguments[0] {
            "introduce" => &["--port", "0"],
            _ => &["--port", "0", "--no-discovery", "--no-qr"],
        };
        let mut command = command(&[arguments, quiet].concat());
        command.stderr(Stdio::inherit());
        change(&mut command);
        let mut child = command.spawn().unwrap();
        let (sender, later) = mpsc::channel();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        std::thread::spawn(move || {
            for line in lines.map_while(Result::ok) {
                let _ = sender.send(line);
            }
        });
        let mut output = Vec::new();
        for line in &later {
            output.push(line);
            if output.last().unwrap().contains("Ctrl-C") {
                break;
            }
        }
        let after = |label: &str| {
            let line = output.iter().find(|line| line.contains(label))?;
            Some(line.split_once(label)?.1.trim().to_string())
        };
        let owner_link = after("On this computer:").unwrap_or_default();
        let (url, owner_token) = match owner_link.split_once("/#owner=") {
            Some((url, token)) => (url.to_string(), token.to_string()),
            None => (owner_link, String::new()),
        };
        let join_link = after("On another device:").unwrap_or_default();
        Self {
            child,
            url,
            owner_token,
            join_token: join_link.split("#join=").last().unwrap().to_string(),
            pin: after("PIN:").filter(|pin| !pin.starts_with("off")),
            output,
            later,
        }
    }

    /// The next line printed after the start, without the time in front.
    pub fn next_line(&self) -> String {
        let line = self.later.recv_timeout(Duration::from_secs(10));
        let line = line.expect("nothing was printed");
        let (time, text) = line.split_once("  ").expect("a time comes first");
        assert!(
            time.len() == 5 && time.as_bytes()[2] == b':',
            "no time: {line}"
        );
        text.to_string()
    }

    /// Kills it without a chance to clean up.
    pub fn kill(&mut self) {
        self.child.kill().unwrap();
        self.child.wait().unwrap();
    }

    /// Presses Ctrl-C and waits for the end.
    #[cfg(unix)]
    pub fn interrupt(&mut self) -> std::process::ExitStatus {
        let id = self.child.id().to_string();
        Command::new("kill").args(["-INT", &id]).status().unwrap();
        self.child.wait().unwrap()
    }

    /// Waits until it ends by itself.
    pub fn wait(&mut self) -> std::process::ExitStatus {
        self.child.wait().unwrap()
    }

    /// In bytes, since it started.
    #[cfg(target_os = "linux")]
    pub fn peak_memory(&self) -> u64 {
        let status = std::fs::read_to_string(format!("/proc/{}/status", self.child.id())).unwrap();
        let peak = status.lines().find_map(|l| l.strip_prefix("VmHWM:"));
        let peak = peak.unwrap().trim().trim_end_matches(" kB");
        peak.parse::<u64>().unwrap() * 1024
    }

    pub fn stranger(&self) -> Device {
        Device {
            http: reqwest::Client::builder()
                .cookie_store(true)
                .build()
                .unwrap(),
            url: self.url.clone(),
            id: String::new(),
        }
    }

    async fn pair(&self, name: &str, key: &str, secret: &str) -> Device {
        let mut device = self.stranger();
        let answer = device
            .post("/api/pair", json!({"name": name, key: secret}))
            .await;
        device.id = body(answer).await["device"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        device
    }

    pub async fn device(&self, name: &str) -> Device {
        self.pair(name, "join", &self.join_token).await
    }

    pub async fn owner(&self) -> Device {
        self.pair("desk", "owner", &self.owner_token).await
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Device {
    /// The same browser, after the server came back on another port.
    pub fn moved_to(self, server: &Server) -> Self {
        Self {
            url: server.url.clone(),
            ..self
        }
    }

    pub fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.http.request(method, format!("{}{path}", self.url))
    }

    pub async fn get(&self, path: &str) -> Response {
        self.request(Method::GET, path).send().await.unwrap()
    }

    pub async fn delete(&self, path: &str) -> Response {
        self.request(Method::DELETE, path).send().await.unwrap()
    }

    pub async fn post(&self, path: &str, body: Value) -> Response {
        self.request(Method::POST, path)
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    pub async fn put(&self, path: &str, body: Value) -> Response {
        self.request(Method::PUT, path)
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    pub async fn state(&self) -> Value {
        body(self.get("/api/state").await).await
    }

    pub async fn begin(&self, recipient: Value, files: &[(&str, &[u8])]) -> Value {
        let files: Vec<Value> = files
            .iter()
            .map(|(path, data)| json!({"path": path, "size": data.len(), "modified": 1_700_000_000_000u64}))
            .collect();
        let request = json!({"recipient": recipient, "files": files});
        body(self.post("/api/transfers", request).await).await
    }

    /// Sends chunks as listed in `missing`, one request each.
    pub async fn upload(&self, begun: &Value, files: &[(&str, &[u8])]) {
        let id = begun["transfer"]["id"].as_str().unwrap();
        for entry in begun["missing"].as_array().unwrap() {
            let file = entry[0].as_u64().unwrap() as usize;
            for chunk in entry[1].as_array().unwrap() {
                let chunk = chunk.as_u64().unwrap() as usize;
                let sent = self.send_chunk(id, file, chunk, files[file].1).await;
                assert_eq!(sent.status(), StatusCode::NO_CONTENT);
            }
        }
    }

    pub async fn send_chunk(&self, id: &str, file: usize, chunk: usize, data: &[u8]) -> Response {
        let start = chunk * CHUNK_SIZE as usize;
        let end = data.len().min(start + CHUNK_SIZE as usize);
        let mut frame = Vec::new();
        chunk::encode(file as u32, chunk as u32, &data[start..end], &mut frame);
        self.send_frames(id, frame).await
    }

    pub async fn send_frames(&self, id: &str, frames: Vec<u8>) -> Response {
        let request = self.request(Method::POST, &format!("/api/transfers/{id}/chunks"));
        request.body(frames).send().await.unwrap()
    }

    /// Sends whole files and returns the transfer's id.
    pub async fn send(&self, recipient: Value, files: &[(&str, &[u8])]) -> String {
        let begun = self.begin(recipient, files).await;
        self.upload(&begun, files).await;
        begun["transfer"]["id"].as_str().unwrap().to_string()
    }
}

/// The JSON of an answer that must be a success.
pub async fn body(response: Response) -> Value {
    let status = response.status();
    let text = response.text().await.unwrap();
    assert!(status.is_success(), "{status}: {text}");
    serde_json::from_str(&text).unwrap()
}

/// The status and `code` of an answer that must be an error.
pub async fn error(response: Response) -> (u16, String) {
    let status = response.status().as_u16();
    let error: Value = response.json().await.unwrap();
    assert!(error["message"].as_str().is_some_and(|m| !m.is_empty()));
    (status, error["code"].as_str().unwrap().to_string())
}

pub fn refused(status: u16, code: &str) -> (u16, String) {
    (status, code.to_string())
}

pub fn folder() -> TempDir {
    tempfile::tempdir().unwrap()
}

pub fn data(length: usize) -> Vec<u8> {
    (0..length).map(|i| (i * 31 / 7) as u8).collect()
}

pub fn computer() -> Value {
    json!({"kind": "computer"})
}

pub fn everyone() -> Value {
    json!({"kind": "everyone"})
}

pub fn only(device: &Device) -> Value {
    json!({"kind": "device", "id": device.id})
}
