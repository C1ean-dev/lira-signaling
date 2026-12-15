# Lira signaling and public room discovery

Run `npm install` and `npm start` on Node.js 20 or newer. The server listens on
`PORT` (9000 by default), preserving PeerJS HTTP routes and the `/peerjs`
WebSocket endpoint. No database or additional service is required.

## HTTPS space invitations

`GET /join` serves the standalone invitation page, with its assets under `/join/`.
Share links shaped as `https://p01--lira--tj9yvq5j5cgs.code.run/join#invite=...`.
The fragment contains the original invitation with its casing preserved; it is
read only by the visitor's browser, without sending SDP, addresses or credentials
to the HTTP server. No database, new secret or other service is needed.

The page automatically attempts to open Lira once for each invitation and offers
**Abrir no Lira** to retry with a user gesture when the browser requires one.
Small invitations use `lira://join?invite=...`; larger ones use gzip with
`lira://join?inviteGzip=...` to stay within Windows' 2081-character external-URL
limit. The HTTPS fragment and copied original invitation remain unchanged.
The page also offers the official Lira download page. Visitors without the app can install it,
return to the same page and open the invitation. The browser may ask to confirm
launching the application. Expired direct-only invitations request a new link;
complete invitations with signaling or IPv6 routes remain usable. The installed
app must include support for the `lira://` protocol and compressed invitations.

This endpoint does not register peers or rooms and does not alter the existing
PeerJS, `/rooms`, `/turn/credentials`, reporting, native updates or P2P routes.
Tests: `node --test test/joinPage.test.mjs test/server.test.mjs`.

Public rooms also have a short link: `GET /r/<code>` redirects to
`/join#invite=<ROOMCODE>`, where `<code>` is the first 10 characters of
`base64url(SHA-256("lira:room-short-link:v1:" + ROOMCODE))` (room code in
uppercase), so hosts build the link locally without registering anything.
It only resolves while the room's signed Hub announcement is active;
unknown or expired codes redirect to `/join#expired=1`. With
`?format=json` it answers `{"code":"<ROOMCODE>"}` (404 when not found, 409
on a prefix collision between active rooms) for the app to resolve a pasted
short link. Responses carry `Cache-Control: no-store`.
Browser checks after installing the development dependencies and a Playwright
Chromium browser: `npm run test:join:browser`.

## Lira application update cache

`GET /updates/lira/latest` returns the last verified stable release metadata from
`C1ean-dev/Lira` using GitHub-compatible fields (`tag_name`, `name`, `body`,
`html_url`, `assets`). Asset download URLs keep pointing to this service
(`GET /updates/lira/assets/:assetId`) for client compatibility, and those routes
respond with `302 Found` directly to the official GitHub Release download URL so
installer binaries (`.exe` / `.apk`) are delivered by GitHub's CDN without
consuming this server's outbound bandwidth or disk space. These routes are
separate from the native `lira-clean` updater (`/updates/lira-clean/*`), which
also redirects `/updates/lira-clean/assets/:assetId` via `302 Found` to GitHub's
short-lived signed CDN URL without exposing the bot token (set
`LIRA_NATIVE_UPDATES_PROXY=1` only if a legacy client requires server-side
streaming fallback).

Every `GET /updates/lira/latest` checks GitHub's latest stable release and
compares it with the cached metadata, without a daily delay. Equal or older
versions keep the cached metadata. A newer version is validated before the
request returns its metadata. Concurrent requests share one refresh.
On startup and once every 24 hours, a background check also refreshes the
metadata cache; its persisted interval does not limit client checks or retries
after failures. GitHub Actions do not need to be enabled: manually published
releases work too.

The local Lira publisher calls `POST /updates/lira/refresh` after making both
installers public on GitHub. Set the same random `LIRA_UPDATE_PUBLISH_TOKEN` secret
on this service and in Lira's ignored `.env.release.local`. Requests must send
`Authorization: Bearer <token>` and JSON `{ "tag_name": "v1.1.208" }`.
The route bypasses the daily interval, verifies that GitHub's latest release
matches that tag and includes both EXE and APK, and replies with
`{ "status": "ready", "tag_name": "v1.1.208" }` once the metadata is validated
and stored. Repeating a completed request is idempotent.
It never accepts uploaded binaries or external download URLs.
An unconfigured service returns 503, an invalid token 401, an invalid tag 400,
and a failed/mismatched refresh 502. Failures preserve the previous cache and
authorized requests may retry immediately. The publisher can also complete a
release cached before its second installer was uploaded.

Release metadata (version tag, asset IDs, declared sizes, and GitHub SHA-256
digests when provided) is validated and published atomically. Metadata requests
wait for the shared refresh, including the initial preparation. A failed refresh
preserves existing metadata and returns the last valid cache with `stale: true`,
even if its last successful check was recent. Lira clients then check GitHub
directly, as they also do when this server is unavailable, returns invalid metadata
or exceeds their 65-second timeout. Their GitHub fallback has its own 15-second
timeout and only accepts official release installers for the platform.
If initialization fails, the 503 response includes the failed stage and a safe
error code and `Retry-After: 30`; the next client request can retry immediately. Upstream bodies,
signed URLs and credentials are never included in this diagnostic.
Only the latest release and its predecessor are retained, allowing an app that
already received the previous download URL to finish updating.

Optional configuration:

- `LIRA_UPDATE_CACHE_DIR`: metadata cache directory (`cache.json`). Defaults to
  the OS temporary directory under `lira-update-cache`. Any legacy `.bin` files
  from previous versions are cleaned up automatically on startup.
- `PUBLIC_BASE_URL` (or `LIRA_UPDATES_BASE_URL` / `LIRA_NATIVE_UPDATES_BASE_URL`):
  optional override for the public URL prefix returned in update metadata
  (defaults to `https://p01--lira--tj9yvq5j5cgs.code.run`).
- `LIRA_NATIVE_UPDATES_PROXY=1`: optional fallback to stream `lira-clean`
  installers through this server instead of redirecting with `302 Found` to
  GitHub's signed CDN URL.
- `GITHUB_RELEASES_TOKEN` (or `GITHUB_TOKEN`, then `GITHUB_REPORT_TOKEN`): optional token for GitHub release
  requests. Public releases work without a token. Credentials are used only for
  requests to `api.github.com`, never forwarded to signed CDN URLs or clients.
- `LIRA_UPDATE_CACHE_DISABLED=1`: disables the background task for isolated server
  tests; it should not be set in the deployed service.

Run `node --test test/liraUpdates.test.mjs test/nativeUpdates.test.mjs test/server.test.mjs`
to verify metadata checks, zero-bandwidth 302 redirects, concurrent requests,
restarts and failure recovery without fetching real release binaries.

## Public rooms

Connect to `wss://p01--lira--tj9yvq5j5cgs.code.run/rooms`. The server sends
`{"type":"READY","protocolVersion":1}` once the discovery connection is ready.
All following messages are JSON:

- `QUERY_ROOMS`: returns each active room as an `ANNOUNCE_ROOM` message.
- `ANNOUNCE_ROOM` with `roomInfo`: registers or updates the connection's room.
- `HEARTBEAT` with `roomInfo`: refreshes its metadata and expiry.
- `UNREGISTER_ROOM` with `roomId`: removes the connection's room.

Room metadata includes `id`, `code`, `name`, `hostId`, `hostName`, `playerCount`,
`maxPlayers`, `color` and optional description, host color, announcement ID and
zone count. Avatars and unknown fields are excluded. Packets are limited to
16 KiB. Announcements and removals are broadcast to connected discovery clients.

Each connection can advertise one room and cannot overwrite or remove another
connection's active room. This ownership check is not user authentication.
Rooms expire after 20 seconds without a heartbeat and are removed when the
owning connection closes. State is held in memory; after a server restart,
clients reconnect and announce again. Use one instance unless shared room state
is added for horizontal scaling.

## Cloudflare TURN credentials

`GET /turn/credentials` issues temporary TURN credentials for the Lira client.
Configure `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_API_TOKEN` as secret
environment variables on the server and redeploy. The application is `lirasvg`.
Keep the API token on the backend; it must never be bundled in a frontend or
committed. GitHub Secrets with these names are safe storage but are not
automatically injected into the running service.

Credentials have a 24-hour lifetime, are shared across clients from an
in-memory cache, and rotate in the background before expiry instead of being
minted on every request. Responses return only `{ iceServers, expiresAt }`
with `Cache-Control: no-store`; CORS permits the desktop, web and Android
clients without cookies. Issuance is bounded to ten requests per minute per
IP (behind the server proxy), with a four-second upstream timeout. Errors are
generic and never include upstream bodies or API tokens. An unconfigured
server returns 503, and upstream failures return 502, allowing the client to
fall back to Metered. Existing PeerJS and discovery routes are preserved.

### Global free-tier usage cutoff

Both TURN endpoints stop issuing new credentials once the provider reports
usage at or above `TURN_USAGE_CUTOFF_RATIO` (default `0.9`) of the free
quota, answering the same generic 503 as an unconfigured provider so no
usage numbers leak to unauthenticated clients. Credentials already issued
stay valid until their 24-hour TTL — there is no mass revocation — which is
why issuance is cut at 90% instead of 100%. Usage readings are cached for
`TURN_USAGE_CACHE_SECONDS` (default 300). If a usage API fails, issuance
fails open with a structured server log, except that a last known reading
at or above the cutoff keeps the cutoff in force.

Metered needs no extra configuration: usage and quota come from its
`current_usage` endpoint using `METERED_SECRET_KEY` (apiKey-only mode cannot
be guarded). Cloudflare usage is only available through the GraphQL
Analytics API, so set `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_ANALYTICS_API_TOKEN` (a separate token with account analytics
read permission; the TURN API token cannot read analytics) to enable its
cutoff. Egress is summed for the TURN key over the current cycle
(`TURN_CLOUDFLARE_CYCLE_START_DAY`, default 1, UTC) against
`TURN_CLOUDFLARE_FREE_EGRESS_GB` (default 1000, the Realtime free egress
allowance shared between SFU and TURN — lower it if SFU shares the quota).
Without those two variables Cloudflare issuance keeps its previous behavior
and logs a one-time warning.

Run `node --test test/turnCredentials.test.mjs test/server.test.mjs` to test the
issuer with a mocked Cloudflare API and the HTTP route with no external calls.

## Metered TURN credentials

`GET /turn/metered-credentials` issues temporary Metered fallback TURN
credentials for the Lira client so no static Metered credentials are bundled in
desktop, web or Android builds.

Configure `METERED_APP_NAME` and `METERED_SECRET_KEY` as secret environment
variables on your server (and optionally `METERED_TURN_URLS` to override the
returned relay URLs, or `METERED_API_KEY` if not using `METERED_SECRET_KEY`).
When `METERED_SECRET_KEY` is configured, the server mints 24-hour credentials via
Metered's REST API, caches them in memory, and pre-stages rotations 12 hours
before expiry with a 2-minute propagation delay before switching active clients.
Responses return `{ iceServers, expiresAt }` with `Cache-Control: no-store` and
share the same 10-requests/minute/IP rate limit as `/turn/credentials`.

## Anonymous issue reporter (`issuesReporter`)

`POST /report-issue` provides an anonymous bug reporting endpoint for Lira clients,
creating GitHub issues (and secret diagnostic Gists) without exposing GitHub tokens
to frontend client bundles.

### Configuration

Set the following environment variables:

- `GITHUB_REPORT_TOKEN` (or `GITHUB_TOKEN`): GitHub Personal Access Token with permissions to create issues and secret gists (`repo` and `gist` scopes).
- `GITHUB_REPO`: Target repository in `owner/repo` format (defaults to `C1ean-dev/Lira` if omitted).

### Request format

Accepts `POST` requests with JSON payloads up to 10 MB:

```json
{
  "title": "Audio distortion when entering room",
  "description": "Steps to reproduce and observed behavior...",
  "systemInfo": {
    "appVersion": "1.1.117",
    "os": "win32",
    "electron": "33.0.0",
    "chrome": "130.0.6723.44",
    "node": "20.18.0",
    "timestamp": "2026-11-03T22:00:00.000Z"
  },
  "rawFiles": [
    { "name": "lira-debug.log", "content": "Log content..." }
  ],
  "logSummaries": {
    "Recent Logs": "Last 50 log lines..."
  }
}
```

- `title`: String between 3 and 250 characters (required).
- `description`: String between 5 and 50,000 characters (required).
- `systemInfo`: Optional object with client environment metadata, formatted as bullet points in the issue.
- `rawFiles`: Optional array of `{ name, content }` objects (files up to 500 KB each). When provided, the server creates a private GitHub Gist and automatically links it in an alert box within the issue.
- `logSummaries`: Optional key-value object rendered as collapsible `<details>` sections.
- `body`: Optional markdown string that completely overrides automatic template formatting.

### Responses and error handling

- `201 Created`: Returns `{ ok: true, issueUrl, issueNumber, gistUrl? }`.
- `400 Bad Request`: Validation failure on title or description length.
- `429 Too Many Requests`: Per-IP rate limiting (maximum 5 submissions per 1-hour window per IP, includes `Retry-After` header with remaining seconds).
- `502 Bad Gateway`: GitHub API upstream error or timeout (8s timeout for issues, 6s for gists).
- `503 Service Unavailable`: Server lacks configured GitHub token.

CORS headers are set to allow requests from any origin (`*`), and `OPTIONS` preflight requests return `204 No Content`. Sensitive credentials are kept strictly server-side.

Run `node --test test/issueReporter.test.mjs` to test the issue reporter with mocked GitHub endpoints and rate limiting validation.

## Environment variables summary

| Variable | Required | Description | Default |
| --- | --- | --- | --- |
| `PORT` | No | HTTP and WebSocket listening port | `9000` |
| `CLOUDFLARE_TURN_KEY_ID` | Yes (for Cloudflare TURN) | Cloudflare Calls TURN key ID | - |
| `CLOUDFLARE_TURN_API_TOKEN` | Yes (for Cloudflare TURN) | Cloudflare Calls TURN API token | - |
| `CLOUDFLARE_ACCOUNT_ID` | Optional | Cloudflare account ID; with the analytics token, enables the Cloudflare usage cutoff | - |
| `CLOUDFLARE_ANALYTICS_API_TOKEN` | Optional | Token with account analytics read, for TURN egress usage via GraphQL | - |
| `TURN_CLOUDFLARE_FREE_EGRESS_GB` | Optional | Free egress quota in GB the cutoff is measured against | `1000` |
| `TURN_CLOUDFLARE_CYCLE_START_DAY` | Optional | Day of month (UTC, 1-28) the Cloudflare cycle starts | `1` |
| `METERED_APP_NAME` | Yes (for Metered TURN) | Metered application subdomain (`<app>.metered.live`) | - |
| `METERED_SECRET_KEY` | Yes (for Metered ephemeral TURN) | Metered Secret Key kept strictly on the server | - |
| `METERED_API_KEY` | Optional | Metered API key fallback when `METERED_SECRET_KEY` is omitted | - |
| `METERED_TURN_URLS` | Optional | Comma-separated Metered TURN URLs override | - |
| `TURN_USAGE_CUTOFF_RATIO` | Optional | Fraction of free quota where issuance stops (0-1) | `0.9` |
| `TURN_USAGE_CACHE_SECONDS` | Optional | Usage reading cache lifetime in seconds (30-3600) | `300` |
| `GITHUB_REPORT_TOKEN` | Yes (for issues) | GitHub PAT for creating issues and secret gists | - |
| `GITHUB_REPO` | No | Target repository (`owner/repo`) for reported issues | `C1ean-dev/Lira` |

## Tests and deployment

Run the test suite:

```bash
npm test
```

This runs all tests using Node's native test runner (`node --test`), covering:
- Room discovery protocol and heartbeat expiration (`test/publicRooms.test.mjs`)
- Cloudflare TURN credentials generation and rate limiting (`test/turnCredentials.test.mjs`)
- Anonymous issue reporting with GitHub API & Gist integration (`test/issueReporter.test.mjs`)
- Server integration with PeerJS, WebSockets, and HTTP routes on the same port (`test/server.test.mjs`)

Deploy this version to the server together with the matching Lira app
integration. The PeerJS signaling, WebSocket room discovery, TURN credentials,
and issue reporting endpoints all run concurrently on a single port. Older app
versions continue using PeerJS normally.

## Catálogo nativo e relay WSS

### Deploy via Docker (Northflank Sandbox ou qualquer host Docker)

Este repositório inclui um `Dockerfile` multi-stage pronto para **Northflank** (plano Sandbox gratuito, always-on e sem cartão) ou qualquer provedor Docker:

1. Conecte o repositório GitHub `C1ean-dev/lira-signaling` (branch `main`) e escolha **Dockerfile** (`/Dockerfile`).
2. Exponha a porta **`9000`** (HTTP/HTTPS público, com suporte a WebSockets) e configure o **Health check** HTTP `GET` em **`/health`**.
3. Em **Environment variables**, configure:
   - `PUBLIC_BASE_URL`: URL pública HTTPS do serviço (ex.: `https://seu-servico.northflank.app`). Usada automaticamente em `/updates/*`, `/report-issue/lira-clean/attachments`, `/p2p/catalog/v1` e `/p2p/relay`.
   - `CLOUDFLARE_TURN_KEY_ID` e `CLOUDFLARE_TURN_API_TOKEN`
   - `SUPABASE_URL` e `SUPABASE_PUBLISHABLE_KEY` (`sb_publishable_...`, nunca `sb_secret_`) para habilitar a sincronização de contas em `/account/*`
   - `SUPABASE_SECRET_KEY` (`sb_secret_...` ou `service_role` JWT, exclusivamente server-side) para persistir salas publicadas (`/published-rooms`) na tabela `public.lira_published_rooms` do Supabase (migração em `supabase/migrations/20261215120000_published_rooms.sql`). Se omitida, `/published-rooms` usa o diretório local `LIRA_PUBLISHED_ROOMS_DIR` (efêmero no Sandbox).
   - `GITHUB_REPORT_TOKEN` (e opcionalmente `LIRA_UPDATE_PUBLISH_TOKEN`)
   - Para **compilar e ativar o relay Rust (`/p2p/relay`)** no build Docker, passe `LIRA_RELAY_SOURCE_TOKEN` (token GitHub com `Contents: Read` em `C1ean-dev/lira-clean`) **ou** `LIRA_BUILD_RELAY=1` (reaproveitando `GITHUB_REPORT_TOKEN`) como variável/build-arg. Para um deploy rápido só com Node (~15s, sem compilar Rust), deixe `LIRA_RELAY_SOURCE_TOKEN` vazio ou defina `LIRA_BUILD_RELAY=0`.

### Serviço Node

Mantenha o runtime **Node**, build `npm ci` (ou `npm install`) e start `npm start`.
O build reutiliza os tokens existentes, nesta ordem: `LIRA_RELAY_SOURCE_TOKEN`,
`GITHUB_RELEASES_TOKEN`, `GITHUB_REPORT_TOKEN` e `GITHUB_TOKEN`. A credencial
selecionada precisa de **Contents: Read** no repositório privado
`C1ean-dev/lira-clean`. Não é necessário criar outro token se o atual já tem
essa permissão. `GITHUB_REPO` indica o repositório de issues e não é um token.
O `postinstall` detecta `LIRA_BUILD_RELAY=true`, obtém uma revisão fixa do núcleo privado,
instala as ferramentas de build necessárias e compila `relay/`. O servidor
inicia esse executável automaticamente e anuncia seu endereço WSS.
O proxy usa automaticamente a escuta local do relay (`127.0.0.1:9001` por padrão)
no servidor; `LIRA_P2P_RELAY_UPSTREAM` só é necessário para sobrescrever esse destino.
O fonte obtido e a credencial não são incluídos neste repositório público. Não use
`--ignore-scripts` no build do servidor. A primeira compilação leva mais tempo.
Sem uma credencial, o catálogo funciona, mas o relay permanece desativado e isso
é informado nos logs. Adicionar a credencial exige refazer o deploy/build.

Depois do deploy, `/health` deve retornar 200, `/p2p/catalog/v1` deve retornar
JSON com `version: 1` e o catálogo deve ganhar o anúncio assinado do relay.
Um catálogo vazio com HTTP 200 ainda não confirma que o relay está disponível.

O estado padrão do Node fica em `.lira-p2p/relay`. Para conservar a identidade
entre deploys, monte um disco persistente e aponte `LIRA_P2P_RELAY_DATA` para ele.
`LIRA_P2P_CATALOG_FILE` pode apontar para o mesmo disco. Sem disco, os clientes
precisam buscar o catálogo atualizado após uma troca de identidade do servidor.

`GET /p2p/catalog/v1` entrega anúncios públicos assinados e temporários.
`POST` recebe até 16 anúncios e oito fontes, valida a identidade Ed25519/PeerID,
os endereços e a validade e retorna o catálogo. O cache tem até 128 nós e
limite de 120 registros por minuto/IP. Não recebe convites ou chaves de salas.
`LIRA_P2P_CATALOG_FILE` permite persistência opcional. Os clientes recompõem o
cache em memória após um reinício se não houver disco persistente.

`/p2p/relay` aceita upgrade WebSocket e encaminha os bytes ao upstream **local
fixo** de `LIRA_P2P_RELAY_UPSTREAM`. Não escolhe destinos a partir da requisição.
`LIRA_P2P_RELAY_BIN` inicia e supervisiona `lira-p2p-node`; preserve sua pasta de
dados. No servidor, o host público vem de `PUBLIC_BASE_URL`, TLS é
terminado na borda e o nó anuncia o caminho seguro `/p2p/relay` e registra sua
identidade nos catálogos. Outros provedores podem definir o endereço multiaddr
em `LIRA_P2P_RELAY_ADVERTISE` e a URL de catálogo em `LIRA_P2P_CATALOG_URL`.

O executável precisa ser compilado a partir da versão de `lira-clean` que contém
WebSocket. O script de preparação do P2P nesse projeto reúne as fontes do relay
e deste serviço com um Dockerfile de múltiplos estágios. Use `/health` para o
health check e armazenamento gravável/persistente em `/var/lib/lira`. As rotas
PeerJS, salas, TURN, relatórios e atualizações permanecem disponíveis no mesmo
servidor HTTP. `npm test` cobre o catálogo HTTP, o proxy binário e essas rotas.
