<div align="center">

<img src="logo.png" alt="pastebox logo" width="110" />

<h1>pastebox</h1>

<p><strong>Self-hostable pastebin with zero runtime dependencies, syntax highlighting, burn-after-reading, and SQLite/JSON storage.</strong></p>

<p>
  <a href="https://github.com/Hinikaa/pastebox/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Hinikaa/pastebox/ci.yml?branch=main&style=flat-square&color=7aa2f7" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7aa2f7?style=flat-square" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-7aa2f7?style=flat-square" alt="Node.js 20+" />
  <img src="https://img.shields.io/badge/dependencies-0-9ece6a?style=flat-square" alt="Zero Dependencies" />
</p>

![pastebox screenshot](demo.png)

</div>

## What is pastebox?

`pastebox` is a single-service, zero-dependency pastebin built on Node.js standard library modules. On Node 22.5+ it stores pastes in SQLite via `node:sqlite` with no native addons; on Node 20 it seamlessly falls back to an atomic JSON-file store. It ships with a dark/light web UI, lightweight client-side syntax highlighting across 12 languages, burn-after-reading links, expiry presets, raw text endpoints, payload size caps, and sliding-window per-IP rate limiting.

## Install

Clone the repository and run directly — no `npm install` or build step required:

```bash
git clone https://github.com/Hinikaa/pastebox.git
cd pastebox
node server.js
```

Or link the CLI globally:

```bash
npm link
pastebox --port 8090 --db ./pastebox.sqlite
```

## Quick tour

Start the server on a custom host, port, and payload limit:

```bash
./server.js --host 127.0.0.1 --port 8090 --db pastebox.sqlite --max-bytes 1048576
```

Create a syntax-highlighted paste expiring in 24 hours:

```bash
curl -s -X POST http://127.0.0.1:8090/api/paste \
  -H "Content-Type: application/json" \
  -d '{
    "title": "rate-limiter.ts",
    "lang": "ts",
    "expires": "24h",
    "content": "export const ok = true;\n"
  }'
# {"id":"k3P9x2Qa","url":"/k3P9x2Qa","raw":"/raw/k3P9x2Qa","title":"rate-limiter.ts","lang":"ts","burn":false,"createdAt":...,"expiresAt":...}
```

Fetch the raw text or JSON payload:

```bash
curl -s http://127.0.0.1:8090/raw/k3P9x2Qa
curl -s http://127.0.0.1:8090/api/paste/k3P9x2Qa
```

Create a **burn-after-reading** secret that self-destructs immediately after its first read:

```bash
curl -s -X POST http://127.0.0.1:8090/api/paste \
  -H "Content-Type: application/json" \
  -d '{"content":"deploy-token=s3cr3t","burn":true,"expires":"10m"}'
```

## Options & reference

### CLI flags & environment variables

| Flag | Env var | Default | Description |
| --- | --- | --- | --- |
| `-p, --port <port>` | `PORT` | `8090` | HTTP listen port (`0`–`65535`) |
| `-H, --host <host>` | `PASTEBOX_HOST` / `HOST` | `127.0.0.1` | Bind address |
| `-d, --db <path>` | `PASTEBOX_DB` | `pastebox.sqlite` | Storage file path (SQLite or JSON fallback) |
| `-m, --max-bytes <n>` | `PASTEBOX_MAX_BYTES` | `1048576` | Max request payload size in bytes (`413` above limit) |
| `--rate-limit <n>` | `PASTEBOX_RATE_LIMIT` | `30` | Max `POST /api/paste` requests per IP per 60s (`429` above limit) |
| `-h, --help` | — | — | Print help and exit |
| `-v, --version` | — | — | Print version and exit |

### HTTP endpoints

| Method & Path | Behavior |
| --- | --- |
| `GET /` | Web UI composer + recent non-burn pastes sidebar |
| `GET /:id` | Syntax-highlighted paste viewer (consumes `burn: true` pastes on read) |
| `GET /raw/:id` (`GET /:id/raw`) | Raw `text/plain; charset=utf-8` content (`X-Content-Type-Options: nosniff`) |
| `POST /api/paste` | Create paste (`content`, optional `title`, `lang`, `expires` or `expiresInSeconds`, `burn`) |
| `GET /api/paste/:id` | Fetch paste metadata & content as JSON |
| `GET /api/pastes` | List up to 20 recent non-burn, non-expired pastes |
| `GET /health` | Health check returning `{ status, storage, version, maxBytes }` |

### Supported language tags & expiry presets

- **Languages (`lang`)**: `text`, `js`, `ts`, `python`, `cpp`, `lua`, `bash`, `json`, `html`, `css`, `sql`, `diff` (common aliases like `javascript`, `typescript`, `py`, `sh`, `c++` are normalized automatically).
- **Expiry presets (`expires`)**: `10m`, `1h`, `24h`, `7d`, `never` (or pass numeric `expiresInSeconds`).

## What pastebox doesn't do

- **No user accounts or ACLs**: put it behind a reverse proxy (Caddy, Nginx, Tailscale) if you need authentication or TLS on a public network.
- **No binary file uploads**: payloads are UTF-8 text capped by `--max-bytes` (1 MiB by default).
- **No server-side rendering bloat or external CDNs**: all highlighting and theme switching happen locally in the browser with zero third-party requests.

## How it compares

| Feature | `pastebox` | `hastebin` / `bin` | `PrivateBin` |
| --- | --- | --- | --- |
| Runtime dependencies | **0** | Express + Redis/FS deps | PHP + Composer + extensions |
| Build / compile step | **None** | Often required | Asset/vendor setup |
| Built-in SQLite + JSON fallback | **Yes** | Separate backend config | Flat files / DB |
| Burn-after-reading | **Yes** | Usually plugin/fork | Yes (E2EE) |
| Built-in rate limiting | **Yes (sliding window)** | Reverse proxy | Config/plugin |

## Under the hood

- **`db.js`**: Automatically selects Node's built-in `node:sqlite` (`DatabaseSync`) on Node 22.5+ and falls back to `JsonStore` (in-memory `Map` flushed atomically via `.tmp` + `renameSync`) on Node 20. Lazy expiry runs on every read and a 60-second timer sweeps expired records.
- **`server.js`**: Native `node:http` server with strict input validation, streaming + `Content-Length` payload enforcement (`413`), sliding-window per-IP rate limiting (`429` with `Retry-After` and `X-RateLimit-*` headers), and safe JSON-in-HTML embedding so a single `GET /:id` consumes burn-after-reading pastes without a second API round-trip.
- **`public/index.html`**: Self-contained Tokyo Night dark/light UI with a single-pass tokenizer for all 12 languages, line-number gutter, one-click clipboard copy, `.txt`/source download, and fork-to-editor flow.

## License

[MIT](LICENSE)
