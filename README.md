# wa-immich-sync

Automatically copy photos and videos shared in **whitelisted WhatsApp groups** into a
self-hosted **[Immich](https://immich.app)** server — one album per group, no manual
download/upload. Plus a **backfill** path for older media via WhatsApp's "Export chat".

It links as an *additional* WhatsApp device (like WhatsApp Web) using
[Baileys](https://github.com/WhiskeySockets/Baileys), watches the groups you whitelist, and
pushes every new image/video to Immich. Uploads are idempotent, so it is safe to restart anytime.

> [!WARNING]
> **Unofficial client.** Baileys logs in as a linked device; this is not an official WhatsApp
> API and carries a small risk of the number being flagged. Use a number you control. The daemon
> only reads media — with two exceptions: it posts a short text **summary reply** in the dedicated
> backfill group after importing a zip, and it can **react** to the photos and videos it copies,
> which is off unless you set it ([Progress reactions](#progress-reactions)).

## Features

- Optional password-protected account and group management UI
- Live sync of images/videos from any number of whitelisted groups
- One Immich album per group (or a single album, or none)
- Whitelist groups by **name or JID**
- Backfill older media by dropping a WhatsApp chat-export `.zip` into a dedicated group
- Idempotent: local content-hash dedup **+** Immich's checksum dedup
- Runs as a small Node daemon or a Docker container

## How it works

```
WhatsApp (linked device)
   │  messages.upsert (live)  +  messaging-history.set (best-effort backfill)
   ▼
src/wa/client.ts ──▶ src/sync/ingest.ts ──▶ outbox (sqlite rows + staged files) ──▶ src/sync/drain.ts ──▶ Immich
                        │ 1. filter to whitelisted groups (resolved from names/JIDs)     │ 1. upload      (src/immich/client.ts)
                        │ 2. extract image/video       (src/wa/mediaExtractor.ts)        │ 2. add to album
                        │ 3. dedup check                (src/sync/dedupStore.ts, sqlite) └ 3. mark synced, remove row + file
                        └ 4. stage bytes to disk, insert an outbox row (src/sync/staging.ts)

Backfill group ──▶ src/sync/backfillIngest.ts ──▶ src/sync/importFolder.ts ──▶ outbox ──▶ src/sync/drain.ts ──▶ Immich
   (a .zip document is downloaded, unzipped, and every photo/video staged + queued
    the same way as live media — there is no separate upload path)
```

Media is durable on disk — fsynced, then the outbox row committed to sqlite — before any upload is
even attempted. `ingest` never talks to Immich directly, so an Immich outage never blocks WhatsApp
or drops a message: it just staged, waiting for `drain` to catch up. `drain` runs on a timer (plus
an immediate first pass on boot so a backlog doesn't sit idle), retries failed uploads with
exponential backoff, and only removes a row (and its staged file) once Immich confirms the upload.
A startup sweep clears any staged file left behind by a crash between staging and the row insert.

### Knowing when it stops

Durability answers "can a photo be lost while the daemon runs". It says nothing
about the daemon not running — an outage on 2026-07-29 went unnoticed for six
days. Three signals cover that:

- **Docker healthcheck.** The daemon rewrites `HEALTH_FILE` every
  `HEALTH_INTERVAL_MS` with two stamps: `daemon` (proves the event loop is
  alive) and `wa` (proves the WhatsApp link is alive, driven by inbound
  WebSocket frames — keepalives included, roughly every 30s — not just chat
  messages, so a whitelisted group being quiet overnight does not by itself
  make the container unhealthy). The container is marked `unhealthy` once
  *either* stamp is older than `HEALTH_STALE_MS`. Check it with `docker ps` or
  run it by hand with `npm run healthcheck`. It reports liveness only — **an
  unreachable Immich is deliberately not unhealthy**, because media still
  queues durably to disk.
- **WhatsApp alerts.** The bot messages `ALERT_TARGET_JID` (its own number by
  default) when the outbox passes `ALERT_OUTBOX_DEPTH` or `ALERT_OUTBOX_AGE_MS`,
  when a whitelisted group has been silent longer than
  `CATCHUP_GAP_THRESHOLD_MS`, when WhatsApp has failed to reconnect
  `ALERT_RECONNECT_FAILURES` times in a row, or when a message could not be
  captured to disk at all. Each condition is rate-limited to one message per
  `ALERT_COOLDOWN_MS`, and that cooldown is persisted, so a restart loop cannot
  turn into a notification storm.
- **`npm run status`.** Adds a Health section, last-media-per-group send times,
  and which alerts have fired.

A detected gap is **reported, not recovered** — WhatsApp does not reliably
re-deliver a window a linked device missed. Fill it by re-importing a chat
export into the backfill group.

## Prerequisites

- Node.js **22.12+** or **24** (uses built-in `fetch`/`FormData` and `process.loadEnvFile`)
- A running Immich server and an **API key** (Immich → Account Settings → API Keys).
  The key needs `asset.upload`, `album.read`, `album.create`, `albumAsset.create` (or full access).
- A WhatsApp account with a free linked-device slot (WhatsApp allows ~4)

## Quick start

```bash
git clone https://github.com/<your-username>/wa-immich-sync.git
cd wa-immich-sync
npm install

cp .env.example .env
#   edit .env: IMMICH_URL, IMMICH_API_KEY, WHITELIST_GROUPS
```

### 1. Pair the device (one time)

```bash
npm run pair
```

Scan the QR: **WhatsApp → Linked Devices → Link a device**. Auth is saved under `data/auth/`.
Press `Ctrl+C` once connected.

This step does not ask WhatsApp for its full history, and drops older messages that arrive while it
runs. To get the most from `BACKFILL=true`, skip it if you already know your group names or JIDs:
start the daemon (step 3) and scan the QR in its log instead.

### 2. Find your group names

```bash
npm run list-groups
```

Copy the group names (or JIDs) you want into `WHITELIST_GROUPS` in `.env`.

### 3. Run

```bash
npm run dev            # foreground (development)
# or
docker compose up -d   # background daemon (restart: unless-stopped)
```

Post a photo in a whitelisted group and watch it appear in Immich (album + main timeline).

## Configuration

All configuration is via environment variables (see `.env.example`):

| Var | Required | Default | Meaning |
|---|---|---|---|
| `IMMICH_URL` | ✓ | — | Immich base URL |
| `IMMICH_API_KEY` | ✓ | — | Immich API key |
| `WHITELIST_GROUPS` | ✓ | — | Comma-separated group **names or JIDs** to sync |
| `BACKFILL_GROUP_JID` | | off | Exact JID (`...@g.us`) of the group whose `.zip` uploads get imported |
| `ALBUM_MODE` | | `per-group` | `per-group` \| `single` \| `none` |
| `SINGLE_ALBUM_NAME` | | `WhatsApp` | Album name when `ALBUM_MODE=single` |
| `MEDIA_TYPES` | | `image,video` | Subset of `image,video` |
| `BACKFILL` | | `true` | Page back through older messages, and request WhatsApp's full history when the daemon itself is paired (not `npm run pair`) |
| `SYNC_REACTION_EMOJI` | | off | Reaction added once a photo or video is saved on this machine and queued for upload, e.g. `⏳`. See [Progress reactions](#progress-reactions) |
| `STORED_REACTION_EMOJI` | | off | Reaction that replaces it once the file is in Immich and in its album, e.g. `✅` |
| `WA_AUTH_DIR` | | `./data/auth` | Where Baileys stores auth. Use a directory for nothing else |
| `DEDUP_DB` | | `./data/synced.db` | sqlite dedup database |
| `OUTBOX_DIR` | | `./data/outbox` | Where media is staged before upload. Must be a directory used for nothing else: the daemon refuses to start if it is the same as, contains, or sits inside `WA_AUTH_DIR` or the `DEDUP_DB` **file** itself (not just its parent directory — `OUTBOX_DIR=./data/outbox` alongside `DEDUP_DB=./data/synced.db` is the shipped default and stays legal), and it also refuses to start if the directory already has unrelated files in it. Its startup sweep deletes every unrecognised file from this directory, so give it a dedicated, empty directory. |
| `DRAIN_INTERVAL_MS` | | `30000` | How often the drain loop checks for due rows (plus one immediate pass on boot) |
| `DRAIN_BATCH_SIZE` | | `10` | Rows processed per drain tick |
| `DRAIN_BASE_BACKOFF_MS` | | `30000` | Starting delay before a failed upload is retried |
| `DRAIN_MAX_BACKOFF_MS` | | `3600000` | Backoff ceiling; raised to `DRAIN_BASE_BACKOFF_MS` if set lower |
| `DRAIN_DROP_AFTER_ATTEMPTS` | | `3` | Retries a row earns before an unusable staged file is treated as terminal and dropped |
| `DRAIN_MAX_DROPS_PER_TICK` | | `5` | Cap on terminal drops per tick, so a directory outage can't empty the queue |
| `HEALTH_FILE` | | `./data/health.json` | Liveness file the Docker healthcheck reads. Subject to the same overlap guard as `DEDUP_DB` and `WA_AUTH_DIR`: it must not sit inside `OUTBOX_DIR` |
| `HEALTH_INTERVAL_MS` | | `60000` | How often the daemon stamps the heartbeat and checks the outbox backlog |
| `HEALTH_STALE_MS` | | `3600000` | Heartbeat age at which the container is reported `unhealthy` |
| `ALERT_TARGET_JID` | | own number | Where WhatsApp alerts are sent |
| `ALERT_COOLDOWN_MS` | | `21600000` | Minimum gap between repeats of one alert condition |
| `ALERT_OUTBOX_DEPTH` | | `50` | Queued items before alerting that Immich is not accepting uploads |
| `ALERT_OUTBOX_AGE_MS` | | `7200000` | Age of the oldest queued item before alerting |
| `ALERT_RECONNECT_FAILURES` | | `10` | Consecutive WhatsApp reconnect failures before alerting |
| `CATCHUP_GAP_THRESHOLD_MS` | | `3600000` | Per-group silence before a gap is reported |

**Whitelist by name or JID.** Each `WHITELIST_GROUPS` entry is matched by group name, or treated
as an exact JID if it contains `@g.us`. If a name matches **multiple** groups, all of them are
synced and a warning is logged — use a JID to target exactly one. A JID is also stable if the
group is later renamed. **Prefer JIDs:** names are chosen by whoever creates a group, so anyone who
adds the bot to a group with a whitelisted name gets that group synced too.

### Progress reactions

With both emojis set, each photo or video is marked in the chat by the linked
account:

| Reaction | Meaning |
|---|---|
| `⏳` | Captured: saved on this machine's disk and queued for upload |
| `✅` | Uploaded to Immich, and filed in its album unless `ALBUM_MODE=none` |

A reaction confirms a step, but a missing one does not prove a failure:

- **No reaction:** the message was not captured, the reaction could not be
  recorded, or WhatsApp has not accepted it yet.
- **Still `⏳`:** Immich is unreachable or refused the file, filing it in the
  album failed (the file itself may already be in Immich), or only the `✅` is
  late. `npm run status` shows what is still queued.

Reactions are sent one at a time, so a large backlog is marked slowly. A failed
one is retried, also after a restart, for up to 7 days: `⏳` counted from the
capture, `✅` from the moment the file reached Immich. If the WhatsApp login data
cannot be read or saved, reactions pause for an hour. After a reconnect they start
once the messages missed meanwhile have come in. Reactions only go to groups
that are whitelisted at that moment. Once the daemon learns that a group was
renamed and no longer matches, it starts no new ones there, but one it is already
sending can still arrive, and a member's device can still ask for an earlier one
again. A retry of the captured emoji then gets an empty reaction, which may clear
an existing reaction but cannot replace it with an outdated captured emoji. The
same happens if the upload state cannot be read. Media from that group is still
copied until the next reconnect. If it is renamed back before then, its reactions
resume at once. If the linked account is
removed from a group whitelisted by name, or leaves it, and is added again, its
name is treated as unknown because it can have changed meanwhile. The same goes
for conflicting renames within one second. Reactions wait for the next reconnect,
unless a newer matching rename confirms the name on this connection. A group that
did not match when the connection opened is picked up at the next reconnect. Files
that come from a chat export get no reactions.

## Account management UI

The optional admin page manages existing Immich accounts and their WhatsApp groups.
Click **Add user**, enter a name and that person's Immich API key, choose their group
and album, then click **Apply and restart**. The same WhatsApp pairing is reused.
Click **Refresh** after adding the bot to a new group; the list comes from the running
connection, without opening another linked device. Exact group IDs can also be pasted.
Create Immich accounts themselves in Immich first. This page connects them to the bridge.

**Remove user** pauses that user's uploads and new captures after applying. Their queued
media, group reservations, original identity and private key stay on disk. **Restore user**
resumes them. **Disconnect** stops new captures from a group; already-queued work still
uploads to its original owner unless that owner is removed too. Changing a group's owner
requires confirmation and affects only new captures. The UI never deletes queued photos
or reuses a removed user's identity. **Replace key** verifies the same Immich owner before
accepting a replacement; a key for another owner must be added as a separate user.

### Enable the page

The UI is off by default. Prepare a strong password file without printing its contents:

```bash
mkdir -p secrets
chmod 700 secrets
umask 077
openssl rand -hex 32 > secrets/admin-password
chmod 600 secrets/admin-password
```

Save the generated password in your password manager. Keep the file outside Git. The
service UID must be able to read it; exposed files are refused. Do not put the password
inside the writable account-config directory. For a local Node process, set:

```dotenv
ADMIN_PASSWORD_FILE=./secrets/admin-password
IMMICH_ROUTING_FILE=./data/admin/routing.json
# Optional; these are the defaults:
ADMIN_HOST=127.0.0.1
ADMIN_PORT=8787
```

Use a dedicated writable directory for routing, mode `0700`, separate from the WhatsApp
auth, outbox and database paths. It holds the private `0600` routing file and generated
key files. Treat it as credential-bearing backup material. The entire directory must be
writable, because saves use atomic replacement. Do not mount just `routing.json` read-only
when enabling the UI. Existing routing files and externally mounted read-only keys work;
make the routing directory private and writable first. The UI never overwrites external
key files. Same-owner key replacement creates a new private file inside this directory.
Retired key files are kept as private recovery material; revoke obsolete API keys in
Immich when they are no longer needed.

For Docker, first set `IMMICH_ROUTING_FILE` in the Compose `.env` (or exported
shell environment). For an existing routed installation, keep its exact current
container path and mount its dedicated private directory writable; do not select
a new empty file. Only a first setup should choose `/app/data/admin/routing.json`.
The override requires this explicit path and sets the container listener and password mount:

```bash
# First setup without an existing override:
docker compose -f docker-compose.yml -f docker-compose.admin.yml up -d --build
# Existing installations: keep EVERY current Compose file, then append admin:
docker compose -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.admin.yml up -d --build
```

Explicit `-f` options disable automatic override discovery. Preserve the complete
existing file chain (including custom auth/data/key mounts, networks and env files)
and inspect `docker compose ... config` before starting. Omit the override filename
above only if that installation does not use it. Keep custom credential directories
outside the build context, or exclude the entire directory in `.dockerignore` and
`.gitignore`; generated `key-*` files are excluded as an additional guard.

It publishes **only `127.0.0.1:8787` on the Docker host**. Open `http://localhost:8787`
on that host, or use an SSH tunnel from your computer. Sign in as **admin** with the
password from the file. Use a private HTTPS reverse proxy for access from another
machine, set `ADMIN_ORIGIN` to its exact origin such as `https://photos-admin.example.test`
(no trailing slash), and forward the Authorization header. Expose no public plain-HTTP
port: the password and submitted Immich keys require HTTPS or a tunnel beyond loopback.
Remote hostnames are refused until `ADMIN_ORIGIN` is configured. No external assets,
analytics or API-key values are returned by the page.

On first start, if the routing file is absent, existing `IMMICH_API_KEY` and exact-JID
`WHITELIST_GROUPS` are copied once into the `default` account. Its key must have **all five
routed permissions**, including `user.read`, before this upgrade. Legacy group names are
refused rather than guessed. If legacy ZIP backfill is enabled, prepare an explicit
routing file first and confirm its group destination and album; setup refuses to silently
turn a ZIP-only group into a live-photo route. A new installation can clear both legacy variables and
start with an empty user list. Existing routing files are retained. To rotate an imported
key whose owner has not yet been recorded, the old key must still verify with `user.read`;
rotate before revoking it. If an imported key is already unusable, remove that user
to pause its reserved routes/queue before adding unrelated owners. Restoring that
import still requires verification of the original key; repair its permissions
or use the private routing recovery procedure to record a verified original
owner identity. Never assign it a different owner. A replacement from another
owner is refused.

Changes are saved but **do not affect the running daemon until Apply and restart**.
A persistent bottom bar keeps **Restart required** and the Apply button visible while
scrolling, including on mobile. It reserves space so the last form fields remain reachable.
After Apply, the page waits for both the WhatsApp connection and its group lookup,
and refreshes group names automatically. If discovery does not finish within about
90 seconds, it shows a retry message; **Refresh** retries without saving or restarting.
Apply refuses while photos/imports are being captured; retry after they finish.
It also checks again just before restarting, so a newly arriving photo cancels
the scheduled restart with an actionable message. Accepted buffered delivery
batches finish before the database closes. The button gracefully exits the daemon. Docker's `restart: always` brings it back; a bare
`npm start` requires you to start it again or use a process supervisor. The page reconnects
and confirms the new process has loaded its revision. Empty configurations and removing
all users are supported. Keep exactly one daemon/admin writer per data directory.
Concurrent browser saves use revision checks instead of overwriting newer settings. If
a process dies during a settings write and leaves `routing.json.lock`, stop the sole daemon,
verify no writer is active, remove that lock file only, then restart. Never remove the
routing/key files or restore old WhatsApp login backups as part of this recovery.

The usual [stopped upgrade and rollback procedure](#upgrade-an-existing-single-account-instance)
still applies. No new pairing or Immich account creation happens when the UI is enabled.

## Multiple Immich accounts, one WhatsApp connection

Keep one daemon, one WhatsApp pairing and one persistent data volume. Set a
single `IMMICH_URL` for your server and `IMMICH_ROUTING_FILE` for account routing.
Each exact group JID selects one account; several groups may select the same
account. Unconfigured groups are rejected before downloading media. Direct
messages and routing by group name are not enabled in this mode.

Each owner creates their own Immich API key with `asset.upload`, `album.read`,
`album.create`, `albumAsset.create` and `user.read`. The last permission verifies
that a matching album belongs to the API-key owner; a same-name album shared by
another user is never selected. Put each key in a separate readable file
with mode `0600` or `0400` (no group/other access). The file contains only the key
and an optional trailing newline. Keep keys out of Git and the routing JSON.

Start with [routing.example.json](routing.example.json):

```json
{
  "version": 1,
  "targets": {
    "alice": { "apiKeyFile": "/run/secrets/immich-alice" },
    "bob": { "apiKeyFile": "/run/secrets/immich-bob" }
  },
  "routes": {
    "111111111111111@g.us": { "target": "alice", "album": "WhatsApp" },
    "222222222222222@g.us": { "target": "bob", "album": "WhatsApp" }
  }
}
```

Mount the config and key files read-only into the existing container, outside
`OUTBOX_DIR`, and add `IMMICH_ROUTING_FILE=/app/config/routing.json` to its environment.
`apiKeyFile` paths are absolute or relative to the routing file's directory.
For bind-mounted secrets, the container's UID must be able to read them; some
Compose secret mounts have world-readable defaults, which this loader rejects.
Use a mode-preserving private bind mount or configure the mount permissions.
A missing, unreadable, exposed or invalid key makes only that target unavailable;
its media stays pinned and queued while healthy accounts start and drain. Logs
identify the target with a sanitized reason. Fix the file and restart to reload
keys. Invalid routing structure or unknown target references still stop startup.

The routing file replaces `WHITELIST_GROUPS`, `IMMICH_API_KEY` and the global
`BACKFILL_GROUP_JID`. Other settings, including media types, backfill history,
reactions and health monitoring, still apply. Omit `album` to use the usual album
mode and group name; `"album": ""` disables filing for that route. Add
`"backfill": true` only to a trusted exact group that may submit chat-export ZIPs
into that target. All members of that group can import into its selected account.
A ZIP caption selects only an album within that account; it cannot select another
account. Captionless ZIPs use the route's album or `SINGLE_ALBUM_NAME`/`WhatsApp Backfill`.

Configuration is loaded at startup. Restart the daemon after adding a user or
route; keep the existing auth volume and do not pair again. Give the new owner a
key file, add a target and their group route, restart, then send one fresh photo.
Verify it in that owner's Immich timeline and album. If reactions are enabled,
verify ⏳ changes to ✅ after the upload and album entry. Send only to groups whose
members have agreed to the configured destination.

Queued rows remember their target and album, so editing a group route cannot
redirect an existing upload. Replayed live history already captured for any target
is skipped; new messages follow the current route. Durable destination receipts
survive terminal staged-file drops: a dropped live message can only be recaptured
when its group again selects its original owner, retaining its original album.
Replayed ZIP submissions also retain their first destination and album; send a
fresh ZIP message to intentionally import the same content for another owner.
Explicit ZIP/folder imports
remain deduplicated per target. Each target has its own credentials and album cache;
a rejected/missing account retains its files and retries without blocking healthy
accounts, including work arriving after another upload stalls. Asset uploads
have a 15-minute deadline; set `IMMICH_UPLOAD_TIMEOUT_MS` to a positive number of
milliseconds for large videos or slow links. Metadata requests keep a 30-second
deadline. `npm run status` includes pending and synced counts by target.
Use the canonical `IMMICH_URL`: routed requests reject HTTP redirects, retaining
uploads for retry without forwarding credentials or media to another location.
Reaction retries show the original capture’s account status while the group is
still authorized, even if its route later selects another owner.

**Keep target IDs tied to the same Immich owner permanently.** Rotate a key only
for that same owner. Use a new target ID for a different account; changing the key
or server behind an occupied target can redirect its queued private media.

### Upgrade an existing single-account instance

Stop it first and preserve a consistent copy of its media database and staged
outbox before upgrading. The first start migrates existing media rows atomically
to target `default`, preserving paths, retries, timestamps and upload results.
If enabling routing on an existing database, include a `default` target with a
key for the original owner, even if all new group routes use other target IDs.
Without it, old queued rows remain retained and deferred; no other account is
used as a fallback. Turning routing off likewise retains non-default queued rows.
Once routing has been enabled, the database retains its protected client policy:
env-only mode uses the original `default` key with owned-album verification,
redirect refusal and bounded requests. Keep the same original owner/server and
all five routed key permissions, including `user.read`, after that config rollback.
Databases that have never enabled routing keep the legacy client behavior.
The daemon checks this policy before each queued attempt, including when a
routed CLI import enables it while an env-only daemon is already running.
Existing login data is unchanged by this migration.

Old folder/ZIP imports store content digests without a WhatsApp submission ID.
Every legacy media-schema upgrade records a durable ZIP cutover time, including
empty databases: old imports may have been uploaded and later dropped without
leaving a local row. In routing mode, an unrecognized ZIP submission must have a
WhatsApp timestamp strictly after that time; older or undated submissions are
rejected before download with a request to send a fresh ZIP message. This applies
even when routing is enabled on a later restart. Known receipts keep their
original target. `npm run status` shows the cutover. Send a fresh ZIP after the
upgrade to confirm its intended owner; exported photos may still be old.
Unrecognized live media from before that cutover (or missing a timestamp) also
cannot enter a non-default account: a terminal drop may have erased its legacy
row. Send it as a fresh message for the new owner. The original `default` owner
can still recover older live media; known receipts retain their original owner.
The status command opens an existing media database read-only and supports both
schemas; inspecting it does not migrate or disrupt a running legacy daemon.

Folder imports select a destination explicitly when more than one target exists:

```bash
npm run import -- /path/to/export --target alice --album "Older Photos"
```

The same imported bytes can be queued independently for different accounts;
deduplication and staged files are scoped to the selected target. Legacy config
without `IMMICH_ROUTING_FILE` keeps working with its original defaults.

Every binary downgrade after this schema migration requires restoring a consistent
pre-migration media DB/outbox backup while stopped, even when only `default`
exists and routing was never enabled. Older binaries cannot write the new
composite keys. Keep the current binary when reverting only routing configuration.
Never restore old WhatsApp
login data; it advances independently.

## Media that arrives late

WhatsApp deletes media from its servers after some time. If a photo or video is already gone when
its message arrives, for example after the bot was off for weeks, the bot asks the phone of its own
WhatsApp account to upload it again. That phone must be online and still have the file. The bot
keeps one minute for recovery, including phone requests, connection waits, retry delays and further
media downloads, then logs an error and goes on with the next message. A timed-out request is cancelled;
reconnecting later does not send it again. A phone request interrupted by a lost connection resumes
on the replacement connection within that same minute, including for a backfill ZIP.
If a newer group lookup excludes the group while a
download is pending, the bot stops recovery and discards those bytes before queueing an upload.

## Backfill (older media)

WhatsApp only delivers a limited, recent slice of history to a newly linked device, and it
**never** gives a member messages sent *before that member joined*. So media older than the bot's
membership cannot be pulled through the live connection at all. Two reliable options:

### Option A — drop a chat export into the backfill group (recommended)

1. Create a group, add the bot, run `npm run list-groups`, set `BACKFILL_GROUP_JID` to the group's
   JID and restart. Everyone in that group can import into Immich, so keep it to people you trust.
   (`BACKFILL_GROUP_NAME` from earlier versions is ignored: a name does not identify a group.)
2. On a phone that **has** the photos: WhatsApp → the source chat → **Export chat → Attach Media**.
3. Send the resulting `.zip` into the backfill group **as a Document** (not as photos — documents
   are not recompressed, so original files and dates are preserved). Optionally set the message
   **caption** to the target album name. The default is the first resolved whitelist group's name;
   until a matching group is found, it is `SINGLE_ALBUM_NAME` or `WhatsApp Backfill`. On first connection,
   a captionless ZIP downloads immediately and waits for the group lookup before choosing its album.
4. The bot downloads, unzips, imports every photo/video, and replies with a summary.

ZIP downloads and album lookups proceed independently. Imports write files one at a time,
without holding up normal photos in the same delivery batch.
If an import finishes before the connection opens, its summary waits for an open connection.
Extracted temporary files are removed before that wait. A failed summary send is logged;
it does not undo an import or report a queued import as failed.
On a permanent WhatsApp logout, pending replies stop waiting. An already downloaded
captionless ZIP uses `SINGLE_ALBUM_NAME` or `WhatsApp Backfill` if no group lookup completed;
its files remain queued for Immich. Pair again to receive more WhatsApp messages.
The configured backfill JID authorizes ZIP imports only; normal photos in that group still need
to match `WHITELIST_GROUPS`.

### Option B — import a folder directly (CLI)

```bash
npm run import -- /path/to/exported/folder --album "My Album"
```

Both paths parse dates from WhatsApp filenames (`IMG-YYYYMMDD-WA####`), falling back to file mtime.

> WhatsApp's "Export with media" caps the number of exported files. For very large chats, copy the
> phone's `WhatsApp/Media/WhatsApp Images` (and `WhatsApp Video`) folders and import those instead.

## Deduplication

Two layers make every path idempotent:

- **Local (sqlite):** import dedup is keyed by the **SHA-1 of the file content**, so the same photo
  re-exported by a different person (different filename) is skipped. Live sync dedups by WhatsApp
  message id.
- **Immich:** the server dedups by checksum, so a duplicate upload never creates a second asset.

A re-compressed or edited copy is genuinely different bytes and is treated as a new asset.

## Docker

```bash
docker compose up -d      # start
docker compose logs -f    # watch
docker compose down       # stop
```

`./data` is mounted so WhatsApp auth + the dedup db survive restarts. To reach an Immich server on
the host, set `IMMICH_URL=http://host.docker.internal:2283`. If Immich runs in its own Docker
stack, see the commented `networks:` block in `docker-compose.yml`.

### Upgrading from Baileys 6.x, and going back

Baileys 7 cannot use the login data of 6.x reliably, so the new version keeps its own in
`auth.db`, inside `WA_AUTH_DIR`, and has to be **paired again once**: run `npm run pair`, or start the
daemon and scan the QR in its log. The dedup database and the outbox are not affected. Until it is
paired nothing new is received, and messages sent before that may never reach the new device, so
upgrade at a quiet moment and check for missing photos afterwards.

The old login files are kept, but only the user the daemon runs as can still read them. To go back,
start the old version again as that user; it uses them. Once the new version works, remove the old
entry under WhatsApp → Linked devices and delete everything in `WA_AUTH_DIR` except `auth.db` and
the `auth.db-wal` and `auth.db-shm` files next to it. The old files grant access to the linked
account for as long as that entry exists.

Do not restore an older copy of `auth.db` once the daemon has connected again. WhatsApp's encryption
keys move on with every message, so with an old copy it may be unable to read new media, and group
members unable to read its messages. Any copy grants access to the account: store it as a credential.

If the login data cannot be read or saved, the daemon does not connect, and WhatsApp keeps new
messages for it. It then does not start; if it is already running, it disconnects and keeps trying
and uploading what it has, and the health check reports the lost link. If `auth.db` is damaged or empty,
stop the daemon, delete `auth.db`, `auth.db-wal` and `auth.db-shm`, and pair again. A single damaged
key does not stop it: the key is ignored, with an error in the log, and WhatsApp is asked for a new one.

Files the daemon creates are readable only by the user it runs as, and at startup it removes other
users' access to `WA_AUTH_DIR`, `OUTBOX_DIR` and the dedup database. It cannot do that for files that
belong to another user, or on a mount without permissions; it then logs a warning and carries on.
Files elsewhere from an earlier version keep their permissions.

## Scripts

| Command | Purpose |
|---|---|
| `npm run pair` | One-time device pairing (QR) |
| `npm run list-groups` | Print the groups you are in (names + JIDs) |
| `npm run dev` / `npm start` | Run the sync daemon |
| `npm run import -- <folder>` | Import an exported-chat folder |
| `npm run status` | Synced counts, outbox depth/age/errors, daemon health, last media per group, and which alerts have fired |
| `npm run healthcheck` | Run the Docker healthcheck by hand; exits non-zero when the heartbeat is stale |
| `npm test` / `npm run typecheck` | Isolated tests (synthetic media and loopback HTTP) / type check |

## Caveats

- Best-effort live backfill: WhatsApp only syncs recent, post-join history to a linked device.
- The daemon sends one summary message per imported zip in the backfill group.
- `.env` and `data/` (WhatsApp credentials) are gitignored — never commit them.

## License

[MIT](./LICENSE)
