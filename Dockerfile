# `bumblebee introduce` for a public address: serves the page and introduces devices to each other.
# It stores nothing and never sees files. See docs/hosting.md.

FROM node:22-slim AS web
WORKDIR /src
COPY package.json package-lock.json ./
COPY web/package.json web/
COPY e2e/package.json e2e/
RUN npm ci -w web
COPY web web
RUN npm run build -w web

FROM rust:1-slim-trixie AS binary
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY --from=web /src/web/dist web/dist
RUN cargo build --release --locked -p bumblebee-share

FROM binary AS licences
RUN apt-get update && apt-get install -y --no-install-recommends curl jq
COPY about.toml LICENSE ./
COPY scripts scripts
RUN scripts/licences.sh THIRD-PARTY-LICENCES.txt

# Only the C library and certificates. Runs as a normal user, and has no shell.
FROM gcr.io/distroless/cc-debian13:nonroot
COPY --from=binary /src/target/release/bumblebee /usr/local/bin/bumblebee
COPY --from=licences /src/THIRD-PARTY-LICENCES.txt /src/LICENSE /usr/share/doc/bumblebee/
EXPOSE 8080
ENTRYPOINT ["bumblebee", "introduce", "--bind", "0.0.0.0", "--port", "8080"]
# Behind a proxy that sets X-Forwarded-For, add --trust-proxy: docker run … bumblebee --trust-proxy
# Never without such a proxy: anyone could then claim to be on your network.
