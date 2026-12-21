# searxng-mcp-server — Design

`searxng-mcp-server` is a Model Context Protocol (MCP) server, written in
TypeScript, that exposes a self-hosted [SearXNG](https://github.com/searxng/searxng)
instance to MCP clients (OpenCode, Claude, Cursor, …). It provides fourteen
tools:

- `search` — query SearXNG and return structured + human-readable results
  (a single query or a 2–5 query batch). Results carry session-stable
  citation refs; `rerank: true` applies a heuristic reorder (query/title
  overlap, freshness, domain boosts) to the whole page, before the cut
  (order in the category section below).
- `image_search` — find images: direct file links, optional thumbnails,
  resolution, format and file size. `_meta.ui` links to the MCP Apps gallery.
- `news_search` — find recent news articles with a freshness filter.
- `video_search` — find videos with previews, duration, view counts, embed
  links and a freshness filter. Apps gallery-backed like `image_search`.
- `music_search` — find music, including direct audio file links when available.
- `paper_search` — find scientific publications: abstracts, authors,
  journal/DOI metadata and direct PDF links.
- `code_search` — code repositories, packages and container images, developer
  docs and programming Q&A (SearXNG `it` and `q&a` categories), always reranked
  by query relevance before the `max_results` slice.
- `fetch_content` — fetch a URL or a citation ref (`ref:N`), or 2–5 of them via `urls` and return clean
  Markdown for LLM consumption, with `outline`/`section` reading controls
  (D14), offset continuation for long pages, and an opt-in Wayback fallback
  for dead links.
- `search_and_fetch` — search and immediately fetch the full content of the
  top results in one call (failed pages degrade to error entries).
- `crawl_site` — BFS-crawl a site same-origin from a seed URL into a
  ref-addressed manifest, robots-aware, with content cached for later
  `fetch_content`.
- `autocomplete` — query suggestions for a prefix (`/autocompleter`).
- `list_engines` — the engines and categories enabled on the instance
  (`/config`); with several `SEARXNG_URLS` instances configured, per-instance
  engines plus their common intersection (D15).
- `doctor` — diagnose the instance: JSON API probe, `/config` reachability,
  unresponsive engines, limiter state.
- `deep_search` — iterative cited dossier (search → fetch → optional
  synthesis); tasks-aware, running as a pollable `io.modelcontextprotocol/tasks`
  task when the client negotiated the extension.

Beyond tools, the server exposes observability resources
(`config://searxng`, `stats://engines/errors`), three built-in skills
(`skill://fact-check/SKILL.md`, `skill://literature-review/SKILL.md`,
`skill://news-monitoring/SKILL.md`) per `io.modelcontextprotocol/skills`,
an MCP Apps gallery (`ui://searxng-gallery/app.html`) per
`io.modelcontextprotocol/ui`, and the `tasks/get`/`tasks/cancel`/
`skills/list`/`skills/get` methods through the SDK's explicit-schema
custom-method seam.

Those three extensions are also **declared**: `capabilities.extensions` in
the `McpServer` options (`src/server.ts`) lists exactly
`io.modelcontextprotocol/tasks`, `io.modelcontextprotocol/skills` and
`io.modelcontextprotocol/ui`, each with an empty settings object — the
specs' "supported, no server-side settings" shape (skills is a MUST in
ext-skills; `directoryRead` is omitted because `resources/directory/read`
is not implemented). The SDK renders the same object into both
`initialize` and `server/discover` responses, and a test pins the
initialize shape (`test/server.test.ts`). Declaring obligates answering:
all served methods are listed above, and the tasks side additionally
gates per request — a client whose `_meta` envelope does not declare
`io.modelcontextprotocol/tasks` gets `-32021` with `requiredCapabilities`
on `tasks/get`/`tasks/cancel` (`src/tasks.ts`).

The server speaks MCP over **stdio** (default) or **Streamable HTTP**
(opt-in, `SEARXNG_TRANSPORT=http` / `--transport http`); the companion
SearXNG instance runs in Docker (loopback-only) and is configured to expose
its JSON API.

## Architecture

```
MCP client
      │  stdio (JSON-RPC) — default
      │  HTTP POST/GET /mcp (Streamable HTTP) — opt-in
      ▼
searxng-mcp-server (node dist/index.js)
      │                        │
      │ HTTP /search?format=json│ HTTP GET (arbitrary URL)
      ▼                        ▼
SearXNG (docker, 127.0.0.1:8888)   external website
```

### Transports

Both transports share the same transport-agnostic `createServer()` factory;
only `src/index.ts` differs:

- **stdio** — the default. The MCP client spawns the process (`npx`) and
  speaks newline-delimited JSON-RPC over stdin/stdout; logs go to stderr.
- **Streamable HTTP** — opt-in. A single `/mcp` endpoint served by plain
  `node:http` and the SDK's `createMcpHandler` in `legacy: 'reject'` mode:
  the endpoint speaks the **2026-07-28 protocol revision only** (per-request
  `_meta` envelopes, no `Mcp-Session-Id` sessions — serving is stateless,
  one fresh `McpServer` per request via the factory, though the
  session-continuity stores described below stay process-scoped). 2025-era
  requests are rejected with an
  unsupported-protocol-version error naming the supported revisions. Every
  request passes through a bearer-token gate (when `SEARXNG_AUTH_TOKEN` is
  set), then `Host` and `Origin` validation (localhost allowlist plus
  `SEARXNG_ALLOWED_HOSTS`/`SEARXNG_ALLOWED_ORIGINS`) — the DNS-rebinding
  protections the MCP spec requires. Binding to a non-localhost `HOST`
  without a token refuses startup (fail-fast in `loadConfig`, not a
  warning). See [HTTP security model](#http-transport) below.

The server is a thin adapter: serving is stateless (one fresh `McpServer`
per HTTP request), but three session-scoped stores deliberately live at
process scope so a ref minted on one request resolves on the next — the
citation ref registry (`sharedRefs`), the crawled-page store (`sharedPages`)
and the task store (`sharedTaskStore`). All three are bounded and TTL'd where
aging matters. SearXNG aggregates upstream search engines; `fetch_content`
retrieves and extracts a single page (or serves a crawled one from the
store).

Fourteen tools are exposed. The category tools — `search`, `image_search`,
`news_search`, `video_search`, `music_search`, `paper_search`, `code_search` —
are generated from a declarative **category registry** (`src/categories/`):
one `defineCategory` declaration per category — tool metadata, upstream
categories, a `supportsTimeRange` flag, a result zod schema, a defensive
projector and per-result markdown lines — from which the input schema
(shared argument atoms), the output envelope
(`query`/`results`/`suggestions`/`unresponsiveEngines`), the handler and the
tool registration are derived. `search` keeps a bespoke slice on top of its
registry entry (user-chosen categories, answers/corrections/infoboxes, batch
`queries`, `min_score`); `fetch_content`, `autocomplete`, `list_engines`,
`search_and_fetch`, `doctor`, `crawl_site` and `deep_search`
are registered beside the registry loop. The category tools never download
media — only URL strings (`thumbnailSrc`/`audioSrc`/`iframeSrc` are hooks for
future embedded previews). Dates pass through `pickPublishedDate` (SearXNG
leaks the string `'None'` for missing dates) and durations through
`normalizeDuration` (numeric seconds are normalized to `M:SS`/`H:MM:SS`).
A category may also declare an optional `rank(query, results, { boostDomains })`
hook; when set, `runCategorySearch` projects the whole page, ranks it, and only
then slices to `max_results` (`code_search` uses it to reuse `src/rerank.ts`).
`include_domains`/`exclude_domains` (shared atoms in `categories/shared.ts`,
host match = exact or subdomain, same rule as the rerank domain boost) filter
after projection through the `keep` seam of `buildCategoryEnvelope`, so they
run before the slice and before refs are minted.
The shared order for ranked results is min_score/domains → rerank → `max_results`
slice → citation refs minted for delivered results only. `search` (and
`search_and_fetch`, batch `queries`, `deep_search`) ranks the whole page the
same way; before this, rerank only reordered the already-cut results.

Instance-bound requests (search family, `autocomplete`, `/config`) ride a
failover client: with `SEARXNG_URLS` set, network errors, timeouts, 5xx, 429
and 403 move to the next instance in order — never 400, which would fail
everywhere — and exhaustion surfaces the last error. An opt-in TTL cache
(`SEARXNG_CACHE_TTL_MS`, default off; in-memory LRU of 128) fronts the same
GETs. `fetch_content` uses neither: its targets are arbitrary web URLs, not
the operator's instances.

Three more instance-facing behaviors (v0.5.0 decisions): with
`SEARXNG_HTML_FALLBACK` on (default off, D13), a `search` that fails with 403
(limiter / JSON API disabled) or answers a non-JSON body is retried without
`format=json` and the `simple`-theme result page is parsed into the JSON
payload's shape by `src/html-results.ts` (linkedom, capped at 30 results) —
for public instances that disable the JSON API. Operator defaults (D16:
`SEARXNG_DEFAULT_LANGUAGE`, `SEARXNG_DEFAULT_SAFESEARCH`, `SEARXNG_MAX_RESULTS`)
are applied in the params layer — a request value always wins, and an
over-ceiling `max_results` clamps with a once-per-process warning. And with
more than one instance configured, `list_engines` fans `/config` out to all
of them in parallel, reporting per-instance `instances` entries (an
unreachable replica degrades to an error entry, never a tool failure) plus
the `commonEngines` intersection (D15); a single instance is byte-identical
to the pre-aggregation output.

## Module layout

| Module | Responsibility |
| --- | --- |
| `src/index.ts` | bin entrypoint: transport selection (`--transport` flag > `SEARXNG_TRANSPORT` env), stdio wiring, HTTP listener lifecycle, signal handling |
| `src/server.ts` | `createServer()` — transport-agnostic server factory |
| `src/tools.ts` | MCP tool registration (registry loop + bespoke handlers) + error boundary (sanitizes reflected strings); task serving lives in `src/tasks.ts` |
| `src/categories/` | category registry: `types.ts` (`CategoryDeclaration` + `defineCategory`), `shared.ts` (argument atoms, envelope builder, projection bounds, marker sanitizers), one file per category, `index.ts` aggregation |
| `src/schemas/` | per-consumer zod modules, no barrel — importers go to the concrete module: `search` (search + batch, infobox cap), `fetch` (incl. the D14 reading controls), `search-and-fetch`, `mappers` (`to*SearchParams`), `doctor`, `list-engines`, `crawl`, `deep-search`; `z.infer` types alongside; per-category schema handles live in `categories/schemas.ts` |
| `src/searxng.ts` | SearXNG HTTP client: failover wrapper, HTML-fallback retry (D13), operator defaults/`max_results` ceiling layer (D16), defensive response projection, batch search, `/config` fan-out + aggregation (D15) |
| `src/html-results.ts` | opt-in HTML fallback parser (D13): linkedom extraction of the `simple` theme's `article.result` structure into the JSON-API result shape, capped at 30 sanitized items |
| `src/autocompleter.ts` | `/autocompleter` client, flat-array suggestion projection and markdown rendering |
| `src/http.ts` | `FetchLike`/`HttpResponseLike` seams + capped stream reading |
| `src/ssrf.ts` | IP classification + guarded undici dispatcher (anti-rebind) |
| `src/fetch.ts` | fetch orchestration: redirect loop + SSRF wiring + HTML/PDF extraction pipeline (D17: HTML-only Readability, other textual bodies verbatim) + offset windows + heading scan/section slice (D14) |
| `src/pdf.ts` | PDF branch of `fetch_content`: unpdf text extraction (`[Page N]` sections), page by page so it stops once the requested window is covered and honours the abort signal; bytes come from `readCappedBytes` in `src/http.ts` |
| `src/extract.ts` | Readability extraction, DOM cleaning/absolutization, text stripping; guards tagless input that parses without a `documentElement` (D17) |
| `src/markdown.ts` | turndown HTML→Markdown + output truncation |
| `src/format.ts` | Markdown rendering + untrusted-content wrapping/sanitization + tool error text |
| `src/cache.ts` | opt-in TTL + LRU cache for instance-bound GETs (default off) |
| `src/config.ts` | env parsing + defaults (warns on stderr for invalid values; warn+clamp ceilings on timeout/size/TTL values and operator defaults, D16; refuses insecure non-localhost HTTP binds) |
| `src/argv.ts` | `--transport stdio\|http` CLI flag parsing (throws on typos — explicit intent) + `--help`/`--version` (stdout, exit 0, before any startup) |
| `src/http-server.ts` | Streamable HTTP stack: `createMcpHandler` (modern-only), bearer gate, Host/Origin validation, passive `/healthz`, `node:http` wiring |
| `src/icon.ts` | MCP `icons` metadata (self-contained data URIs) for the server and every tool |
| `src/version.ts` | `VERSION` constant (kept in sync with package.json by a test) |
| `src/refs.ts` | citation ref registry (Stage 1): bounded, monotonic, process-scope URL↔ref map; `sharedRefs` singleton |
| `src/rerank.ts` | heuristic rerank (Stage 2): pure scoring (query/title overlap, freshness decay, domain boosts), stable ties; applied to the whole page before the `max_results` slice |
| `src/doctor.ts` | instance doctor (Stage 2): primary-instance probes (JSON API, `/config`, unresponsive engines, limiter) into structured checks |
| `src/observability.ts` | `config://searxng` and `stats://engines/errors` resources (Stage 2), defensively projected |
| `src/crawl.ts` | `crawl_site` (Stage 3): BFS over guarded fetches, robots prefix matching, bounded `PageStore` (`sharedPages`) |
| `src/archive.ts` | Wayback fallback (Stage 3): dead-link classification + availability-API lookup; policy refusals never trigger it |
| `src/tasks.ts` | `io.modelcontextprotocol/tasks` (Stage 4): store (UUIDv4 ids, immutable terminal states, cooperative cancellation, TTL + bounds) + the wire side — `CreateTaskResult` construction (field passthrough verified against SDK v2.6.0), `tasks/get`/`tasks/cancel` handlers, `-32021` capability gate |
| `src/deep-search.ts` | `deep_search` loop (Stage 4): search → select → guarded fetch → dossier; optional OpenAI-compatible/Ollama synthesis |
| `src/skills.ts` | built-in skills (Stage 5): Agent Skills-format bodies as `skill://` resources + `skills/list`/`skills/get` with sha256 manifests |
| `src/apps.ts` | MCP Apps gallery (Stage 6): `ui://` HTML resource + `GALLERY_TOOL_META` linking image/video tools |
| `src/otel.ts` | OTel trace passthrough (Stage 7, SEP-414): validated `traceparent` from the `_meta` envelope, propagated via AsyncLocalStorage |

Dependency direction (per-module, as imported): `config`, `http`, `ssrf`,
`extract`, `markdown`, `version`, `icon`, `cache`, `html-results`, `refs`,
`rerank`, `otel` and the registry core (`categories/types` +
`categories/shared`, mutually type-only) are leaves. Above them: the category files →
`categories/shared`/`types` (paper also reuses `general`'s date helper);
`categories/schemas` → `schemas/mappers` → `categories/shared` (one-way:
mappers does not import categories back); `format` → categories +
`schemas/{search,search-and-fetch,fetch,crawl,doctor,list-engines}`;
`searxng` →
`cache`/`categories`/`html-results`/`http`/`config`/`schemas/{search,list-engines,mappers}`; `autocompleter` → `searxng`/`cache`/`format`/`config`;
`doctor`/`observability` → `searxng` (+ shared/config types); `crawl` →
`fetch`/`refs`/`schemas/crawl` + `categories/shared`; `archive` → `fetch` (error
classification) + `categories/shared`;
`deep-search` → `searxng`/`fetch`/`otel`; `tasks` → `categories/shared`/zod/SDK
(store + CreateTaskResult wire + RPC handlers); `skills`/`apps` → the MCP SDK
(+ embedded content); `pdf` → `http`; `fetch` →
`config`/`ssrf`/`extract`/`markdown`/`pdf`/`http`/`schemas/fetch`/`otel` (+ type-only
`crawl` for the store); `tools` → `config`/`fetch`/`format`/`schemas/*`/`searxng`/
`autocompleter`/`categories` plus type-only imports of `http` (`FetchLike`),
`ssrf` (`LookupAll`) and `cache` (`TtlCache`), and the MCP SDK; `server` →
`config`/`tools`/`cache`/`icon`/`version`/`observability`/`skills`/`apps`
(+ MCP); `http-server` →
`config`/`server`/`tools` (types) (+ MCP server root and the
`@modelcontextprotocol/node` adapter); `index` → `argv`/`config`/
`http-server`/`server`/`version` (+ MCP stdio transport). All network seams (`FetchLike`, DNS `lookup`) are
injectable — including at the MCP boundary, where `ToolDeps` threads them
from `registerTools`/`createServer` — so the whole surface is unit-testable
without monkey-patching.

## SearXNG JSON API notes

Hard-to-discover facts encoded in `src/searxng.ts` (verified against
`searx/webadapter.py` / `searx/webutils.py`):

- Keys: `query`, `results`, `answers`, `corrections`, `infoboxes`,
  `suggestions`, `unresponsive_engines`. There is **no** `number_of_results`.
- `answers[]` are **objects** (`Answer.as_dict()`, `{answer, url?, engine?}`),
  not plain strings.
- `unresponsive_engines[]` are **`[engine, message]` pairs**, not names (projected as
  fixed-length `string[2]`, not `z.tuple`, so draft-07-only clients can validate it).
- `engines` (comma-separated) **is** parsed from the query string even though
  it is absent from the public API docs (removed there as "no longer supported"
  in upstream #6346, 2026-07; still works). The `engines` tool argument depends
  on it — re-verify on each image bump; `categories` are validated server-side
  (unknown values dropped); `time_range` is validated in `parse_time_range`.
- `max_results` has no server-side parameter — the client slices the page.
- `timeout_limit` (seconds, float) caps how long SearXNG waits for engines; it is
  min'd with the per-engine timeouts and `outgoing.max_request_timeout`, so it
  can only shorten the wait. A non-numeric value gives 400. Every search request
  sends 80% of `SEARXNG_TIMEOUT_MS` in seconds (floor 1 s, so 8 s by default),
  so SearXNG answers with the results that arrived and slow engines appear in
  `unresponsiveEngines`.
- `/autocompleter` is GET-only and reads just `q`; with the
  `X-Requested-With: XMLHttpRequest` header it returns a flat JSON array of
  strings, without it an OpenSearch-shaped `[prefix, [results], …]` payload
  (facts verified against `searx/webapp.py`).
- 403 usually means `format=json` is not enabled in `search.formats`
  (or, with `SEARXNG_HTML_FALLBACK` on, triggers the HTML fallback, D13).

Engine-specific credentials (e.g. the OpenAlex `api_key`, which replaced the
deprecated `mailto` polite pool in February 2026 — see
[searxng#6513](https://github.com/searxng/searxng/issues/6513)) are configured
in `searxng/settings.yml`, never in this server. The MCP server itself needs
no API keys. Since upstream #6870 the instance also needs `general.contact_url`
(`SEARXNG_CONTACT_URL`), else Wikipedia/Wikidata/OSM disable themselves and
`search` loses infoboxes.

## Security model

- **SSRF guard** (`fetch_content` only; the SearXNG target is operator
  config): scheme allowlist (http/https), embedded credentials rejected,
  private/reserved/special IPv4+IPv6 ranges blocked (IANA registries incl.
  CGNAT, benchmarking, AS112, 6to4 relay, Teredo, ORCHID, NAT64), IP-literal
  tricks normalized (brackets, zone IDs), and — critically — the same guarded
  DNS lookup is used for **both** pre-validation and the connect-time
  dispatcher hook, so DNS rebinding between check and connect is re-checked.
  Every redirect hop is re-validated; https→http downgrades are refused;
  redirects are capped; `ALLOW_PRIVATE_HOSTS=true` opts out deliberately.
  The search path, whose target is operator config rather than an arbitrary
  URL, refuses redirects outright (`redirect: 'manual'` — any redirect
  response is an error, so `SEARXNG_URL` must point directly at the instance).
- **Bounded resources**: one `AbortController` per logical request spanning
  all hops; streamed reads capped at `MAX_RESPONSE_BYTES` (applied to
  decompressed bytes); non-textual Content-Types are refused on
  `fetch_content`: the gate allows the `text/*` family, `application/json`,
  `application/xml`, any `application/*+xml` type and `application/pdf`
  (routed to the unpdf text-extraction branch instead of Readability) —
  exact tokens with a parameter boundary, so prefix siblings like
  `application/xml-dtd` are refused; responses without a Content-Type
  header are treated as textual and keep the legacy Readability path; among
  the allowed textual types only `text/html` and `application/xhtml+xml` go
  through Readability, every other textual body (plain text, Markdown, JSON,
  feeds) passes through verbatim (D17) — Readability's constructor rejects a
  tagless document, and re-rendering source text through it mangles the
  original; output capped at `MAX_CHARS` (an `offset`
  window may continue it); per-call `timeout_ms` bounded to 120 s.
  Residual risk: HTML parsing (Readability + turndown) and PDF text
  extraction run synchronously on the event loop — a hostile document can
  stall the server for the parse duration — but the input is bounded by the
  5 MiB response cap.
- **Prompt-injection mitigation**: all web-derived text is wrapped in an
  untrusted-content banner; embedded close markers *and forged open markers*
  (including zero-width/control-character gaps) are neutralized; meta fields
  rendered outside the wrapper additionally have control/format characters
  collapsed so trusted-looking lines cannot be forged; tool error messages
  that reflect attacker-controlled strings are sanitized identically.
  Residual risk: fuzzy near-markers (e.g. `UNTRUSTED_WEB_CONTENT > > >`) are
  NOT neutralized — the guarantee is scoped to the exact marker strings.
  `structuredContent` string values are marker-defused — the same
  close/forged-open neutralization recurses through arrays and objects —
  but carry no banner: clients that render structured data directly get no
  wrapper.
- **Secrets**: `SEARXNG_USERNAME`/`SEARXNG_PASSWORD` are used only to build
  the `Authorization` header; error messages surface only the sanitized
  origin of `SEARXNG_URL` (embedded credentials are stripped at config load);
  nothing is ever logged to stdout (JSON-RPC only).

### HTTP transport

- **Liveness probe**: `GET /healthz` answers `200 {"status":"ok"}`
  unauthenticated and without touching SearXNG — probes must be cheap and
  side-effect free; readiness (is SearXNG reachable?) is the operator's
  reverse-proxy concern. Host/Origin validation still applies, and every
  other path keeps the 404 behavior.
- **Fail-fast exposure guard**: `loadConfig` *throws* (unlike the
  warn-and-fallback env parsing) when `SEARXNG_TRANSPORT=http` would bind a
  non-localhost `HOST` without `SEARXNG_AUTH_TOKEN` — an unauthenticated
  remote bind must never come up by accident. `0.0.0.0`/`::` count as
  non-localhost. Docker/compose deployments (where the container must bind
  `0.0.0.0`) therefore always pair the bind with a token.
- **Bearer auth** (`SEARXNG_AUTH_TOKEN`): the SDK's `requireBearerAuth` gate
  answers `401`/`403` with proper `WWW-Authenticate` challenges. The token
  is verified by comparing SHA-256 digests with `timingSafeEqual` — no
  early-exit length leak; the token value never reaches logs or errors.
  A static token has no expiry, so the synthesized `AuthInfo` carries a
  far-future `expiresAt` (the SDK rejects tokens without one).
- **DNS-rebinding protection**: every request's `Host` and `Origin` headers
  are validated against the localhost allowlist plus operator-supplied
  extras (`SEARXNG_ALLOWED_HOSTS`/`SEARXNG_ALLOWED_ORIGINS`); the SDK
  helpers deny unparsable/`null` origins and answer `403`. Requests without
  an `Origin` pass — non-browser MCP clients do not send one.
- **Protocol-era strictness**: `legacy: 'reject'` — no 2025-era serving, no
  session state to hijack or leak. The trade-off is explicit: clients must
  speak (or negotiate to) the 2026-07-28 revision; older HTTP clients get a
  typed unsupported-protocol-version error naming the supported revisions.
- **TLS** is deliberately not implemented: the server binds loopback by
  default, and remote deployments terminate TLS at a reverse proxy
  (`docker-compose.http.yml` + `nginx/mcp-proxy.conf` show the pattern).
- **Lifecycle**: Shutdown is bounded by `SHUTDOWN_TIMEOUT_MS` (default 5 s, minimum 100 ms): if a graceful `close()` does not finish within it — or a second signal arrives — the process exits immediately with code 0.

## Non-goals

Deliberate scope cuts, with the reasoning (stable — do not relitigate
without new evidence):

- **Arbitrary paragraph-range addressing in `fetch_content`** — v0.5.0
  shipped heading-level addressing (`outline`/`section`, D14); numeric
  windows beyond the existing `offset` and paragraph-range schemes remain
  out of scope.
- **General scraping / JS-rendering tiers for `search`** — the opt-in HTML
  fallback (D13) covers exactly one case, a JSON-disabled instance, parsed
  defensively and capped at 30 results; full scraping tiers (JS rendering,
  solver services) stay out of scope.
- **OAuth for the HTTP transport** — a static bearer token suffices for a
  self-hosted, single-operator deployment.
- **JavaScript rendering / scraping tiers for crawling** — `crawl_site`
  (v1.0.0) crawls static HTML through the same guarded pipeline as
  `fetch_content`; JS rendering, solver services and depth beyond same-origin
  stay out of scope.
- **ML reranking** — the shipped `rerank` is a transparent heuristic
  (overlap/freshness/domain weights in `src/rerank.ts`); model-based reranking
  stays out (dependency weight).
- **deep_search synthesis without operator config** — `SEARXNG_SYNTHESIS_URL`
  is opt-in and the dossier degrades gracefully; the server never requires a
  client-side LLM (Sampling is deprecated in 2026-07-28).
- **Random public SearXNG instances** — most disable the JSON API and 429
  aggressively; self-hosted is this project's core privacy stance.
- **Per-domain blocklists / learning** — no current need; SearXNG already
  filters upstream.
- Hosted search backends, replacing SearXNG itself, the deprecated HTTP+SSE
  transport and 2025-era Streamable HTTP sessions (the HTTP path is
  modern-only, 2026-07-28, by design).
