# pastebox

Self-hostable pastebin. SQLite storage, expiry, raw view, minimal web UI.

## Overview

Uses Node's built-in `node:sqlite` module rather than pulling in
`better-sqlite3` or an ORM -- no native build step, no `npm install`, one
file for storage on disk. Pastes get a short random ID, optional expiry
(checked lazily on read and swept every 60s), a raw text endpoint, and a
plain HTML view.

Requires Node 22.5+ (`node:sqlite` is a newer built-in and prints an
"experimental" warning on startup -- it works, the API just isn't frozen
yet upstream).

## Usage

```
node server.js
```

Defaults to port 8090 and `pastebox.sqlite` in the current directory;
override with `PORT` and `PASTEBOX_DB` environment variables.

Open `http://localhost:8090` for the web form, or use the API directly:

```
curl -X POST http://localhost:8090/api/paste \
  -H "Content-Type: application/json" \
  -d '{"content": "hello", "expiresInSeconds": 3600}'
# {"id":"AO58b4BY","url":"/AO58b4BY","raw":"/AO58b4BY/raw"}

curl http://localhost:8090/AO58b4BY/raw
```

## Notes

- Pastes are capped at 1 MiB -- this is for text, not a file host.
- No auth, no rate limiting, no deletion endpoint. Put it behind a reverse
  proxy that handles TLS and access control if it's going to be reachable
  from outside a LAN.
- `expiresInSeconds` omitted or `0` means the paste never expires.

## License

MIT, see `LICENSE`.
