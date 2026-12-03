# TurboFetch

[![tests](https://github.com/sonaldilmith/TurboFetch/actions/workflows/test.yml/badge.svg)](https://github.com/sonaldilmith/TurboFetch/actions/workflows/test.yml)

A download engine for **Windows 10 and 11** — a real segmented downloader, not a
`curl` wrapper. It splits each file across several HTTP connections, checkpoints
progress to disk so any download survives a pause, a dropped connection, an app
restart or a machine reboot, and it enforces a global bandwidth limit.

Node.js 18+ is the only requirement (Node 20/22/24 all fine). No native modules,
no `npm install`, no build step.

![The TurboFetch window](docs/screenshot.png)

```
TurboFetch.cmd          -> starts the engine and opens the app window
TurboFetch-Stop.cmd     -> stops it again
node src/cli.js get URL -> headless download straight from a terminal
```

---

## What it does

| Capability | Details |
| --- | --- |
| Segmented transfer | Probes `Content-Length` + `Accept-Ranges`, then splits the file into up to 32 byte ranges transferred in parallel |
| Resume | Checkpoints every segment in `<file>.tfmeta` next to a `<file>.tfpart` payload; a fresh app instance picks up mid-file |
| Safe output | The destination name only appears when the file is complete and verified — never a half-written `.exe` |
| Retry | Per-connection exponential backoff (0.5s → 15s), resumes from the exact byte that failed; `429`/`503` honour the origin's `Retry-After` instead of retrying blind |
| Queue | Configurable simultaneous downloads, pause/resume per task or for the whole queue |
| Name safety | Destination names are reserved across the whole queue, so adding the same link twice at once yields two files instead of two writers on one part file |
| Preflight | Refuses a compressed body (`content-encoding` other than identity) and fails fast when the disk cannot hold the file, instead of discovering it halfway |
| Digest check | Any digest the origin advertises (`Content-MD5`, `x-ms-blob-content-md5`, `x-amz-checksum-*`, `x-goog-hash`, RFC 9530 `Digest`) is verified after transfer; a mismatch is reported and the bytes are kept as `<file>.corrupt` instead of being published |
| Range loss | If the origin answers a partial request with the whole body mid-transfer, the task restarts as one stream rather than mixing bytes from two responses |
| If-Range | Resumed segments send `If-Range` (ETag or Last-Modified), so a changed remote file forces a clean restart |
| Rate limit | Shared token bucket, so the limit covers all connections of all files |
| Proxy | `auto` (reads HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY, loopback always direct), `none`, or an explicit URL with credentials; HTTPS targets are tunnelled with CONNECT and keep segmented ranges |
| Origin auth | `--user user:pass` sends Basic credentials, including after a redirect; `-H/--header` adds any extra header (Referer, Cookie, X-Api-Key) |
| Server fallbacks | Works with servers that ignore `Range` (single stream) and with chunked responses of unknown size |
| Filenames | `Content-Disposition` incl. RFC 5987, URL decoding, Windows reserved names / illegal chars, no overwrite |
| Live UI | Local web app with per-task speed, ETA, progress, filters, settings drawer — updates over Server-Sent Events |
| Persistence | Queue and progress survive restart; downloads paused when you quit resume automatically |
| Integrity | One-click SHA-256 of the downloaded file over the API |

Not included (deliberate, keeps it dependency-free): BitTorrent, browser
extension capture, proxies/authentication other than what is in the URL, and
multi-part/parallel queue priorities.

---

## Quick start

1. Install [Node.js](https://nodejs.org) 18 or newer (LTS installer, defaults are fine).
2. Double-click **`TurboFetch.cmd`**.
3. The engine starts on `127.0.0.1` and opens its own app window (Edge or Chrome
   `--app` mode; falls back to your default browser).
4. Paste a link, press **Add download** (or Enter). Paste several lines to queue a batch.

If a window does not appear, the console prints the URL — open
`http://127.0.0.1:7717/` yourself. Starting the launcher again just re-opens the
window; it never runs two engines.

To stop it, close the app window and run **`TurboFetch-Stop.cmd`**, or end the
`node` process. Pressing **Pause all** before quitting is not required —
in-flight downloads are checkpointed and resume on the next start.

### Terminal use

```bat
node src\cli.js get https://example.com/ubuntu.iso
node src\cli.js get https://example.com/a.zip https://example.com/b.zip -o D:\Downloads
node src\cli.js get https://example.com/big.iso -c 16 --limit 2048 --retries 5
node src\cli.js get https://example.com/private.zip -H "Referer: https://example.com/app/" --user alice:s3cret
node src\cli.js list                  :: queue from the running engine, or the last checkpoint
node src\cli.js list --json           :: machine-readable queue for scripts
node src\cli.js hash D:\Downloads\big.iso
node src\cli.js serve --no-open     :: engine only, no window
```

`-c` connections, `--limit` in KB/s, `-o` output folder, `-n` output name,
`--retries` per connection, `-q` quiet. Ctrl+C pauses safely: rerun the same
command to continue from where it stopped.

### URL only, no existing link?

Any direct HTTP(S) URL works. Time-limited signed links (S3, Azure Blob SAS,
Dropbox `?dl=1`) are fine, but note the resume checkpoint pins the URL: if a
signed link expires mid-download the retries will fail and you must re-add it.

---

## How the engine works

```
            +------------------- probe -------------------+
  URL ----> |  GET Range: bytes=0-0  ->  206 + Content-Range
            |  or 200 (no ranges) -> Content-Length or unknown
            +-----------------------+--------------------+
                                    |
                      plan segments (size / connections)
                                    |
        +--------------+------------+------------+--------------+
        |  segment 0   |  segment 1 |  segment 2 |  segment N   |
        |  Range: a-b  |  Range: c-d | ...        |  Range: y-z  |
        +------+-------+-----+------+-----+------+------+-------+
               |             |            |             |
               +--------+----+-----+------+------+------+
                        |          |             |
                 positional writes to file.tfpart (pwrite)
                        |          |             |
                 token bucket  ->  global rate limit
                        |
             all segments done -> rename to file -> delete .tfmeta
```

Key implementation choices, all in `src/engine/`:

- **`probe.js`** — one-byte ranged GET, not HEAD: many CDNs answer HEAD without
  `Accept-Ranges`, and a 206 proves ranges actually work. Also extracts the file
  name and validator headers (`ETag`, `Last-Modified`).
- **`task.js`** — one `DownloadTask` per file. Segments write to the same file
  descriptor with positional writes, so no lock/merge step. Every 200 ms the
  progress event fires; at most once a second the checkpoint is rewritten.
- **Resume validity** — a checkpoint is only reused when URL, total size,
  range support, `ETag` and `Last-Modified` all still match, so a changed remote
  file restarts instead of producing a corrupt mix.
- **`net.js`** — minimal HTTP(S) layer with redirects, `AbortSignal` cancel,
  idle timeout and `rejectUnauthorized` toggle.
- **`manager.js`** — queue, concurrency cap, settings, atomic `state.json`
  persistence (`tmp` + rename) and change events for the UI.
- **`tokenbucket.js`** — one bucket for the whole process, so the KB/s setting is
  a real ceiling rather than a per-connection one.

---

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Download folder | `%USERPROFILE%\Downloads` | created on demand |
| Connections per file | 8 | 1–32; files under 128 KB always use one |
| Simultaneous downloads | 3 | 1–16 |
| Speed limit | 0 (unlimited) | KB/s across every connection |
| Retries per connection | 3 | exponential backoff 0.5s→15s |
| Resume unfinished on start | on | |
| Allow invalid TLS certificates | off | for self-signed intranet hosts |

Files you will find on disk:

```
%LOCALAPPDATA%\TurboFetch\state.json     queue + settings + checkpoints
%LOCALAPPDATA%\TurboFetch\server.json    pid/port of the running engine
<download folder>\name.ext               finished file
<download folder>\name.ext.tfpart        partial payload (delete to restart)
<download folder>\name.ext.tfmeta        resume checkpoint (delete to restart)
```

Portable mode: set `TURBOFETCH_DATA_DIR=D:\some\folder` to move the state file,
and `TURBOFETCH_PORT=8080` to pin the port.

---

## Development

```bat
npm test               :: 40 unit + integration tests, incl. proxy (forward + CONNECT),
                       :: Basic auth, custom request headers, pause/resume,
                       :: dropped connections, range loss, duplicate links,
                       :: digest mismatch, If-Range, Retry-After, gzip guard, headers,
                       :: rate limiting, unknown sizes
npm run smoke          :: boots the real app, downloads through its HTTP API,
                       :: checks bytes on disk, SSE stream and clean shutdown
node tools/demo-origin.js   :: slow 60 MB test origin on port 7801
node tools/seed-demo.js     :: point a running engine at a temp folder + queue demo files
```

Layout:

```
src/engine/     probe, task, manager, net, token bucket, helpers
src/server/     HTTP API + SSE (server.js), desktop entry (app.js), UI in public/
src/cli.js      terminal client
test/           node:test suites
tools/          smoke test, demo origin
```

The API is plain JSON on loopback: `GET /api/state`, `POST /api/downloads`,
`POST /api/downloads/:id/{pause,resume,cancel,retry,remove,open,reveal,hash}`,
`POST /api/settings`, `POST /api/queue`, `GET /api/events` (SSE).
Requests from non-loopback hosts are rejected, and the socket only listens on
`127.0.0.1`, so nothing is exposed to your LAN.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `TurboFetch needs Node.js 18 or newer` | Install Node from nodejs.org, reopen the terminal, retry |
| Window does not open | Open the printed `http://127.0.0.1:<port>/` link manually |
| Two engines / port in use | The launcher is single-instance; if a stale `server.json` remains, run `TurboFetch-Stop.cmd` |
| Download restarts from 0 | The server ignored `Range`, or `ETag`/size changed; the UI shows `1 conn` for non-resumable servers |
| Speed stays far below the limit | Server caps per-connection throughput — raise connections per file |
| `HTTP 403` on a signed link | The link expired; re-add it |
| Antivirus flags the downloaded `.exe` | TurboFetch writes the file as sent; scan it, don't whitelist it |

## License

MIT.
