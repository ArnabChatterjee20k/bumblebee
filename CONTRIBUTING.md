# Contributing

Thanks for helping. For anything bigger than a small fix, please open an issue first, so we agree on what to build.

1. You need Rust (stable, 1.89 or newer), a C compiler, and Node 22 or newer.
2. `npm ci && npm run build && cargo run -- serve` starts it. Open the printed address on your phone.
3. Make your change on a branch, with a test. A bug fix comes with a test that failed before.
4. Before you push: `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`,
   `npm run check`, `npm test`. The browser tests are `npm run e2e` after `npx playwright install chromium` and
   `cargo build --release`.
5. Try it by hand, with a phone if you can. Open a pull request that says what people will notice.

`AGENTS.md` has the layout and the rules, for people as much as for agents. The most important: never overwrite a file, don't
trust what another device sends, and the page has to work on plain http.

Found a security problem? Please don't open a public issue. Use "Report a vulnerability" on the repository's Security tab.

By contributing you agree that your work is under the [MIT licence](LICENSE).
