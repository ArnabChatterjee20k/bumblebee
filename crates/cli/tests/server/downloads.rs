use std::io::{Cursor, Read};

use bumblebee_core::chunk::CHUNK_SIZE;
use reqwest::{Method, Response, header::HeaderMap};
use serde_json::json;

use crate::support::{Device, Server, body, data, error, everyone, folder, refused};

async fn part(device: &Device, path: &str, headers: &[(&str, &str)]) -> (u16, HeaderMap, Vec<u8>) {
    let mut request = device.request(Method::GET, path);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let answer: Response = request.send().await.unwrap();
    let (status, headers) = (answer.status().as_u16(), answer.headers().clone());
    (status, headers, answer.bytes().await.unwrap().to_vec())
}

/// What both a file and a zip must do.
async fn check_ranges(device: &Device, path: &str) -> (HeaderMap, Vec<u8>) {
    let (status, headers, whole) = part(device, path, &[]).await;
    let size = whole.len();
    assert_eq!(status, 200);
    assert_eq!(headers["content-length"], size.to_string());
    assert_eq!(headers["accept-ranges"], "bytes");
    let etag = headers["etag"].to_str().unwrap();
    assert!(etag.starts_with('"') && etag.ends_with('"'));

    let (status, answer, rest) =
        part(device, path, &[("range", "bytes=7-"), ("if-range", etag)]).await;
    assert_eq!(status, 206);
    assert_eq!(
        answer["content-range"],
        format!("bytes 7-{}/{size}", size - 1)
    );
    assert_eq!(answer["content-length"], (size - 7).to_string());
    assert!(rest == whole[7..]);
    let (status, _, middle) = part(device, path, &[("range", "bytes=3-9")]).await;
    assert_eq!((status, &middle[..]), (206, &whole[3..10]));
    let (status, _, end) = part(device, path, &[("range", "bytes=-4")]).await;
    assert_eq!((status, &end[..]), (206, &whole[size - 4..]));

    let old = [("range", "bytes=7-"), ("if-range", "\"old\"")];
    let (status, _, again) = part(device, path, &old).await;
    assert_eq!((status, again.len()), (200, size));
    let past = format!("bytes={size}-");
    let (status, answer, _) = part(device, path, &[("range", &past)]).await;
    assert_eq!(status, 416);
    assert_eq!(answer["content-range"], format!("bytes */{size}"));

    let head = device.request(Method::HEAD, path).send().await.unwrap();
    assert_eq!(head.headers()["content-length"], size.to_string());
    (headers, whole)
}

#[tokio::test]
async fn a_file_downloads_whole_or_in_parts() {
    let dir = folder();
    let server = Server::start(dir.path());
    let device = server.device("phone").await;
    let big = data(CHUNK_SIZE as usize + 12345);
    let id = device
        .send(everyone(), &[("घर/नमस्ते \"1\".html", &big)])
        .await;
    let (headers, whole) = check_ranges(&device, &format!("/api/transfers/{id}/files/0")).await;
    assert!(whole == big);
    let disposition = headers["content-disposition"].to_str().unwrap();
    assert!(disposition.starts_with("attachment; filename=\""));
    // Windows allows no quotes in names, so they were replaced when the file arrived.
    let one = if cfg!(windows) { "_1_" } else { "%221%22" };
    let name = format!("%E0%A4%A8%E0%A4%AE%E0%A4%B8%E0%A5%8D%E0%A4%A4%E0%A5%87%20{one}.html");
    assert!(
        disposition.ends_with(&format!("filename*=UTF-8''{name}")),
        "{disposition}"
    );
    assert_eq!(headers["content-type"], "text/html");
    assert_eq!(headers["x-content-type-options"], "nosniff");
    let missing = device.get(&format!("/api/transfers/{id}/files/1")).await;
    assert_eq!(error(missing).await, refused(404, "not_found"));
}

#[tokio::test]
async fn a_folder_downloads_as_a_zip_whole_or_in_parts() {
    let dir = folder();
    let server = Server::start(dir.path());
    let device = server.device("phone").await;
    let big = data(3_000_000);
    let files: [(&str, &[u8]); 3] = [
        ("trip/a.txt", b"hello"),
        ("trip/big", &big),
        ("trip/none", b""),
    ];
    let id = device.send(everyone(), &files).await;
    let (headers, whole) = check_ranges(&device, &format!("/api/transfers/{id}/zip")).await;
    assert!(
        headers["content-disposition"]
            .to_str()
            .unwrap()
            .contains("\"trip.zip\"")
    );

    let mut archive = zip::ZipArchive::new(Cursor::new(whole)).unwrap();
    assert_eq!(archive.len(), 3);
    for (index, (path, content)) in files.into_iter().enumerate() {
        let mut entry = archive.by_index(index).unwrap();
        assert_eq!(entry.name().unwrap(), path);
        let mut unpacked = Vec::new();
        entry.read_to_end(&mut unpacked).unwrap();
        assert!(unpacked == content);
    }
}

#[tokio::test]
async fn unfinished_files_cannot_be_downloaded() {
    let dir = folder();
    let server = Server::start(dir.path());
    let device = server.device("phone").await;
    let files: [(&str, &[u8]); 2] = [("a", b"one"), ("b", b"two")];
    let begun = device.begin(everyone(), &files).await;
    let id = begun["transfer"]["id"].as_str().unwrap();
    device.send_chunk(id, 0, 0, b"one").await;
    let list = body(device.get(&format!("/api/transfers/{id}/files")).await).await;
    assert_eq!(
        list,
        json!([
            {"index": 0, "path": "a", "size": 3, "complete": true},
            {"index": 1, "path": "b", "size": 3, "complete": false},
        ])
    );
    let ready = device.get(&format!("/api/transfers/{id}/files/0")).await;
    assert_eq!(ready.text().await.unwrap(), "one");
    let early = device.get(&format!("/api/transfers/{id}/files/1")).await;
    assert_eq!(error(early).await, refused(404, "not_found"));
    let early = device.get(&format!("/api/transfers/{id}/zip")).await;
    assert_eq!(error(early).await, refused(400, "invalid"));
}
