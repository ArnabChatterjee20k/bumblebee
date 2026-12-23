//! How fast files go in and out over loopback, with sender and server sharing the processor:
//! `cargo test --release --test throughput -- --ignored --nocapture`

#[allow(dead_code)]
#[path = "server/support.rs"]
mod support;

use std::sync::Arc;
use std::time::Instant;

use bumblebee_core::chunk::{self, CHUNK_SIZE};
use serde_json::{Value, json};
use support::{Device, Server, computer, data, everyone, folder};
use tokio::sync::Semaphore;

const PARALLEL: usize = 4;
const MEGABYTE: f64 = 1_000_000.0;

/// Sends files that all hold the start of `content`, several requests at a time like the web app.
async fn upload(
    device: &Arc<Device>,
    recipient: Value,
    count: usize,
    content: &Arc<Vec<u8>>,
    size: usize,
) -> String {
    let files: Vec<Value> = (0..count)
        .map(|i| json!({"path": format!("many/{i}.bin"), "size": size, "modified": 0}))
        .collect();
    let request = json!({"recipient": recipient, "files": files});
    let begun = support::body(device.post("/api/transfers", request).await).await;
    let id = begun["transfer"]["id"].as_str().unwrap().to_string();
    let chunk_size = CHUNK_SIZE as usize;
    let chunks: Vec<(u32, u32)> = (0..count as u32)
        .flat_map(|file| (0..size.div_ceil(chunk_size) as u32).map(move |chunk| (file, chunk)))
        .collect();
    let free = Arc::new(Semaphore::new(PARALLEL));
    let mut requests = Vec::new();
    for batch in chunks.chunks((chunk_size / size).max(1)) {
        let permit = free.clone().acquire_owned().await.unwrap();
        let (device, id, content, batch) =
            (device.clone(), id.clone(), content.clone(), batch.to_vec());
        requests.push(tokio::spawn(async move {
            let mut frames = Vec::new();
            for (file, chunk) in batch {
                let start = chunk as usize * chunk_size;
                chunk::encode(
                    file,
                    chunk,
                    &content[start..size.min(start + chunk_size)],
                    &mut frames,
                );
            }
            assert_eq!(device.send_frames(&id, frames).await.status(), 204);
            drop(permit);
        }));
    }
    for request in requests {
        request.await.unwrap();
    }
    id
}

async fn download(device: &Device, path: &str) -> usize {
    let mut answer = device.get(path).await;
    assert_eq!(answer.status(), 200);
    let mut size = 0;
    while let Some(block) = answer.chunk().await.unwrap() {
        size += block.len();
    }
    size
}

fn report(what: &str, bytes: usize, started: Instant) {
    let seconds = started.elapsed().as_secs_f64();
    println!(
        "{what:<44} {:>7.0} MB/s  ({seconds:.2} s)",
        bytes as f64 / MEGABYTE / seconds
    );
}

#[ignore = "measures speed; run in release mode"]
#[tokio::test(flavor = "multi_thread")]
async fn throughput() {
    let dir = folder();
    let server = Server::start(dir.path());
    let device = Arc::new(server.owner().await);
    let content = Arc::new(data(1 << 30));
    for (what, count, size) in [
        ("1 GiB file", 1, 1 << 30),
        ("10,000 files of 10 KiB", 10_000, 10 * 1024),
    ] {
        let total = count * size;
        let started = Instant::now();
        upload(&device, computer(), count, &content, size).await;
        report(&format!("{what}, to the computer"), total, started);

        let started = Instant::now();
        let id = upload(&device, everyone(), count, &content, size).await;
        report(&format!("{what}, to a device"), total, started);
        if count == 1 {
            let started = Instant::now();
            let read = download(&device, &format!("/api/transfers/{id}/files/0")).await;
            assert_eq!(read, total);
            report(&format!("{what}, download"), total, started);
        }
        for time in ["first", "second"] {
            let started = Instant::now();
            let read = download(&device, &format!("/api/transfers/{id}/zip")).await;
            assert!(read > total);
            report(&format!("{what}, {time} download as zip"), total, started);
        }
    }
    println!(
        "peak memory {:>7.0} MB/s",
        server.peak_memory() as f64 / 1e6
    );
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    println!(
        "idle memory {:>7.0} MB/s",
        server.idle_memory() as f64 / 1e6
    );
}
