//! Makes sure there is a page to embed when the web app has not been built.

use std::fs;
use std::path::Path;

const PLACEHOLDER: &str = "<!doctype html><meta charset=\"utf-8\"><title>bumblebee</title>\
<p>This bumblebee was built without its web app. Run <code>npm run build</code> and build it again.</p>";

fn main() {
    let dist = Path::new("../../web/dist");
    let index = dist.join("index.html");
    if !index.exists() {
        fs::create_dir_all(dist).expect("cannot create web/dist");
        fs::write(index, PLACEHOLDER).expect("cannot write web/dist/index.html");
    }
    println!("cargo::rerun-if-changed={}", dist.display());
}
