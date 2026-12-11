# Changelog

All notable changes to `cachegate` are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this project
uses [semantic versioning](https://semver.org/).

## [Unreleased]

### Added
- **A per-request cache bypass**: `X-Cachegate-Off: 1` (`true` / `yes` / `on`) skips both the exact and
  the semantic lookup and both writes for that request, and dispatches to the provider with the same key
  and the same payload. Absent or any other value changes nothing. It is a request header, not an
  environment gate - a caller who needs a fresh answer can ask per request, and a mixed workload can send
  both paths through the same router and key.
- **Anthropic's prompt-cache usage is no longer dropped**: the adapter carries `cache_read_input_tokens`
  and `cache_creation_input_tokens` on both the streaming and the non-streaming path, and a caller's
  `cache_control` markers reach the provider byte-for-byte (E100.110).

### Changed
- **The Anthropic price table is current, and cache-aware**: the 5.5-era ids the fleet runs are priced
  (Haiku 5.5's 100K-token long-context tier included), cache reads cost 0.1x and cache writes 1.25x the
  model's input rate, and a model with no rate returns **null** (unknown) instead of being priced at
  Sonnet's rate - the router already sorts an unknown price last, so it cannot win as free (E100.116).

### Fixed
- **URL and email literals are no longer folded into the exact-cache key by default** (E100.115).
  `normalizeText` replaced every URL/email with `<var>` before hashing, so two prompts differing only
  in a URL (or an email) shared one cached answer — a wrong answer, not a miss. Like numbers/dates,
  slotting is now per-category and **off by default**: `CACHE_KEY_SLOT_URL=true` and
  `CACHE_KEY_SLOT_EMAIL=true` restore the old folding. Self-hosters who relied on URL/email slotting
  for a higher hit rate opt in; the default errs toward a miss.
- **The semantic cache could serve a different question's answer under a long shared system prompt**
  (E100.114). It embedded the whole conversation (`system: …\nuser: …`) as one text, and the local
  MiniLM reads only the first few hundred tokens — so under a long system prompt or a document, two
  different final questions embedded almost identically and a wrong answer could be served. It now
  embeds **only the last user turn**, and requires the **system prompt / prior context to match
  exactly** (a SHA-256 hash) before any hit. The slot guard still refuses literal date/number
  differences in that last turn. Entries written before this change were embedded over the whole
  conversation, so they are **not served** (a miss, never a wrong answer; the list is 200/model with
  a 1-hour TTL, so it self-heals quickly).
- **The semantic cache matched two different questions that shared one document** (E100.121). The local
  MiniLM embeds one pooled vector, so a document placed in the same user turn as the question outweighed
  the question: two different questions on one document scored up to **1.0000** (400+ words) and ≥0.93 at
  120 words, and the context hash did not help because the document was inside the embedded turn. It now
  splits the last user turn at its **final paragraph**: everything before it (the document) joins the
  **context hash** and must match exactly, and only the final paragraph (the question) is embedded. A
  final paragraph longer than the embedder's window gets **no semantic match**. Questions asked without a
  document, and exact-cache behaviour, are unchanged; the recommended fix errs toward a miss, never a
  wrong answer. (A single-paragraph caller layout with the instruction and text on one turn — e.g. a
  one-line tagging prompt — has no paragraph boundary and is unaffected; see the row for the residual.)

## [1.5.0] - 2026-12-08

### Added
- MinHash/LSH pre-filter ahead of the semantic-cache cosine scan (`08c95a8`, #35), with the band-match fix
  in `0069c0b` (#36): fan-out falls from 23% to 3% and lookups run 4-10x faster than brute force.
- OpenRouter pricing is refreshed at boot and on an interval (`b1c0d42`) - before this, OpenRouter could
  never win a cost comparison.
- The slot-value guard so "2024-01-15" no longer matches "2024-03-22", plus the local-model Windows load
  fix (`b270553`, #37).

### Fixed
- **The published tarball omitted `lsh.js`** while `semanticCache.js` requires it at load, so
  `npm install cachegate` installed a package that crashed on startup. `files` now carries it, and
  `test/pack.test.js` packs the tarball listing and fails on any relative `require` that does not resolve
  inside it.
- `package.json` now carries `repository`, `homepage` and `bugs`, so readers arriving from npm can find
  the project.

## [1.4.2] - 2026-09-13

### Security
- Scrubbed private product/company names and a private domain link out of every public comment and
  doc that had them — `server.js`, `metrics.js`, `redisClient.js`, `streaming.js`, `README.md`,
  `CHANGELOG.md`, `CONTRIBUTING.md`, and three test files. These were all technical explanations
  ("this decision was made for one specific hosted deployment's topology," etc.) generalized to
  describe the pattern rather than name the deployment — no technical content was removed, only the
  private names. `CONTRIBUTING.md`'s link to that deployment's own domain is gone entirely.
- Removed `.github/ISSUE_TEMPLATE/beta-feedback.md` — a closed-beta feedback template for a private
  hosted product's own account/plan-limit fields, misplaced in this public repo. This repo already
  has its own `bug_report.md`/`feature_request.md`; this one didn't belong here at all.
- Postgres-backed metrics (`DATABASE_URL`/`MEMOCODE_ROUTER_DATABASE_URL`) now verifies the server's TLS
  certificate by default (`rejectUnauthorized: true`) instead of the previous hardcoded
  `rejectUnauthorized: false` — encrypted-but-unverified is no longer the only option. Most managed
  Postgres providers (RDS, Neon, Supabase) need no further config; a provider that issues a
  self-signed certificate per instance instead (Render's managed Postgres is a confirmed example)
  needs `PGSSL_CA` or `PGSSL_CA_PATH` set to that CA. `PGSSL_INSECURE=true` is the explicit, loud
  escape hatch back to the old behavior for a deployment that can't set either yet — see
  `.env.example`. **Not fully opt-in**: a self-hosted deployment already pointed at a Postgres with a
  self-signed/private-CA certificate and neither new variable set will fail to connect after
  upgrading, by design — the alternative (staying silently unverified) is the finding this fixes.

### Fixed
- `npm run eval:semantic-cache` was broken in the published package — `eval/` was never in
  `package.json`'s `files` list, so the script it runs didn't exist post-`npm install`. Added
  `eval/semantic-cache-eval.js` and its data file (not the `.test.js`, which isn't needed at runtime).

### Docs
- `SECURITY.md` no longer claims this project is "pre-1.0" (it's 1.4.x) or defers naming supported
  versions to a future 1.0 release that already happened several versions ago. Also dropped a stale
  maintainer-only setup note that should have been removed before this repo went public.
- `CONTRIBUTING.md`'s "Releasing" section described an automatic push-triggered release; the actual
  trigger has been manual-only (`workflow_dispatch`) since an earlier, undocumented change — corrected
  to describe the real procedure (bump the version, merge, then run the workflow from the Actions tab).
- `.github/workflows/release.yml`'s own header comment claimed "this repo has never tagged a release,
  zero tags" — no longer true (v1.3.1, v1.4.0, v1.4.1 all exist, created by this same workflow's own
  tagging step) — and fixed a latent YAML structure issue (`workflow_dispatch` was indented under a
  fully-commented-out `on:` key; GitHub's own parser tolerated it, a stricter one wouldn't).

## [1.4.1] - 2026-09-12

### Removed
- README no longer advertises a hosted product that is not launched.

## [1.4.0] - 2026-09-12

The **features** in this release are additive and opt-in — each ships gated off by default (an env
var, or a value that matches today's behavior), so an existing deployment that changes nothing gets
no new behavior out of them.

**One change here is NOT opt-in, and that is deliberate.** The `trust proxy` default flipped from
`1` to `false` — a fail-open to fail-closed security fix. Read the upgrade note below before
upgrading if anything sits in front of this service.

### Changed — UPGRADE NOTE for proxied deployments
- **`trust proxy` is now configurable, and its default is secure rather than convenient.** It was
  hardcoded to `1`: correct for a single reverse proxy, wrong for the topology this repo's README
  documents (`docker run -p 4000:4000`, no proxy). There, `1` tells express to trust
  `X-Forwarded-For`, which is client-controlled, so a caller can present a fresh IP on every request
  and the per-IP limiter on the key-holding routes is defeated — fail-**open**, and silent. The
  default is now `false`, which behind a real proxy fails **closed** and loud: the limiter keys
  globally until it is set, one env var away from correct.
  **If you run behind a proxy, set `TRUST_PROXY=1` (single hop) or your real hop count.** An
  unparseable value now refuses to start rather than silently changing limiter scope, and a Render
  deployment gets a boot-time warning when it is unset. The Cloud deployment must set it explicitly
  in its own `render.yaml` / `RENDER-ENV-MAP.md`.


### Added
- **A slotting measurement line, so the URL/email slotting decision can be made on data instead of
  taste.** Every exact-cache lookup logs one line —
  `[cacheslot] hit=<0|1> model=<m> url=<0|1> email=<0|1> date=<0|1> number=<0|1> numbers_gate=<0|1>` —
  which over a week splits hit rate by whether slotting fired. It reports the **gated** rules too
  (`date`, `number`) while that gate stays off, so enabling it can be priced without enabling it.
  Disable with `CACHE_SLOT_STATS=0`.
  - Honest limit: this is the hit rate **among requests that slot**, not the rate they would have had
    without slotting. The true counterfactual needs a second lookup per request, which would be a
    behaviour change — and this measurement is not allowed to change the thing it measures.
  - The slotting rules are now a single shared list (`SLOTTERS` in `cache.js`) that both `normalizeText`
    and the reporting read, so the measurement cannot drift from the behaviour it measures. The existing
    key tests are the regression guard: they are unchanged and still pass.

- **Two more providers — DeepSeek and OpenRouter** — and a provider registry
  (`providers/index.js`) underneath them. Requests are still routed purely by
  the model name: `deepseek-*` (e.g. `deepseek-flash`, `deepseek-v4-pro`) goes
  to DeepSeek, and any `vendor/model` id (e.g. `meta/llama-3-70b`,
  `deepseek/deepseek-chat`) goes to OpenRouter. Adding a provider is now one
  module plus one line in the registry: model detection, client construction,
  the "which key is missing" error and both dispatch paths (direct and
  `router:` tier) all read from it instead of hardcoding a pair.
  - **DeepSeek cost tracking is timer- and cache-aware.** DeepSeek bills input
    in two tiers (cache hit vs miss) and every rate has a peak and an off-peak
    value (off-peak is exactly half), so `cost_usd` — and therefore cost-based
    routing — follows the current billing window instead of one flat rate.
    Its `prompt_cache_hit_tokens`/`prompt_cache_miss_tokens` usage fields are
    mapped through, so a cached request shows its real (much lower) cost rather
    than being priced as if nothing was cached.
  - **OpenRouter pricing is fetched, not hardcoded.** Its catalog spans many
    vendors and changes without a release of this project, so prices come from
    OpenRouter's own `/models` endpoint and are cached in-process. When a
    model's price is unknown, `cost_usd` is `null` — deliberately **not** `0`,
    which cost-based routing would read as "free" and would win every
    comparison. Optional `HTTP-Referer`/`X-Title` attribution headers are sent
    only when `OPENROUTER_SITE_URL`/`OPENROUTER_SITE_NAME` are configured, and
    the upstream provider OpenRouter actually used is surfaced per response.
- **`saved_usd` ($ saved)**: `rangeSummary()`, `GET /stats`, and the
  dashboard now report estimated dollars saved by cache hits (average
  cost of a same-model miss × that model's hit count), alongside the
  existing hit-rate numbers.
- **Prompt canonicalization** (`cache.js`): the exact-cache key now
  normalizes whitespace/case/Unicode/structural punctuation and
  canonical field ordering before hashing, so cosmetic variants of an
  identical prompt share one cache entry. Email/URL literal slotting
  (`<var>` placeholders) is unconditional; number/date slotting is
  gated behind `CACHE_KEY_SLOT_NUMBERS` (default **off**) since it can
  make genuinely different prompts ("15% of 200" vs. "25% of 900")
  collide on an *exact* cache with no similarity threshold.
- **Local embeddings backend** (`embeddings.js`): `all-MiniLM-L6-v2`
  (384-dim) via `@huggingface/transformers`, gated behind
  `SEMANTIC_CACHE_LOCAL_EMBEDDINGS` (default **off** — OpenAI stays the
  default embeddings backend). `npm run eval:semantic-cache` runs a
  curated precision/recall harness against whichever backend is
  active, for an apples-to-apples comparison before switching.
- **Request coalescing** (`coalescing.js`): concurrent identical
  cache-miss requests now share one upstream dispatch instead of each
  triggering its own — a joiner's metrics row is marked `coalesced` and
  inherits the leader's `quality_score`, not omitted like a cache hit.
- **Guardrails** — PII redaction (`pii.js`, gated behind
  `GUARDRAILS_PII_REDACTION`): pattern-based detection/redaction of
  emails, phone numbers, SSNs, credit cards, and common API-key/secret
  shapes before a prompt ever reaches a provider or the cache. Prompt-
  injection detection + policy (`guardrails.js`, gated behind
  `GUARDRAILS_ENABLED`): heuristic detection of instruction-override,
  system-prompt-leak, and jailbreak patterns, `block`/`flag`/`log`
  policy actions (default `flag`, since heuristics can false-positive).
- **`quality_score` reward signal** (`metrics.js`): every dispatch now
  records `1.0` (clean success) / `0.5` (success after failover) /
  `0.0` (failure); cache hits correctly omit it. `providerStats()`
  gained `avgQualityScore`, null-tolerant like the existing
  `avgLatencyMs`.
- **Health-scoring "shed" tier** (`router.js`): `SHED_ERROR_RATE`
  (default 0.9) and `SHED_QUALITY_SCORE` (default 0.2) fully exclude a
  clearly-degrading candidate from a tier's pool — stricter than the
  existing 50% "unhealthy" filter, which only deprioritizes. A
  deterministic fallback to the full ranked list applies if shedding
  would leave the pool empty. Stateless — both scores come fresh from
  the existing rolling-window stats on every call, no new
  circuit-breaker store or timers.
- **Cascade routing** (`cascade.js`, gated behind `CASCADE_ENABLED`):
  for a `router:` virtual model, dispatch to the cheapest candidate
  first and escalate to the next-ranked one if its confidence is below
  `CASCADE_CONFIDENCE_THRESHOLD` (default 0.5) — orthogonal to
  `failover.js`'s error-driven retry. Confidence is per-provider:
  OpenAI via native `logprobs` (near-zero marginal cost, opted into
  only when cascade is active); Anthropic via an opt-in grader model
  (`CASCADE_GRADER_MODEL`, unset means fail-open — no Anthropic
  escalation), a bounded single extra request rather than the 2-3×
  cost multiplier self-consistency re-sampling would impose.
- **Observability + tracing** (`tracing.js`, new): a request-scoped
  `trace_id`, returned as `X-Cachegate-Trace-Id` and threaded through
  every `metrics.record()` call a request makes (cache hits, each
  dispatch attempt, a coalesced leader/joiner pair, a cascade's
  cheap-then-escalated pair), so one request's full path can be
  reconstructed from its metrics rows. OpenTelemetry export (gated
  behind `OTEL_ENABLED` + `OTEL_EXPORTER_OTLP_ENDPOINT` — unset means
  the SDK never initializes at all): a root span per request plus
  child spans for cache lookup, coalescing wait, and each dispatch
  attempt.

### Fixed
- **The semantic cache could serve a plain-text answer to a `json_object` caller.** The exact cache
  keyed `response_format`; the semantic path never did. A caller that asked for JSON could receive
  cached prose, fail to parse it, and surface the failure as an upstream outage rather than a cache
  miss. Matching there is by embedding, so the shape cannot live in a key: it is now stored beside
  each entry and enforced as a hard filter. The allowed direction is asymmetric ON PURPOSE — a
  request that demands nothing about the answer's shape can still be served an entry that predates
  the gate (so the upgrade is not a cache flush), while a request that *does* demand a shape may only
  be served by an entry that proves it matches. The answer-shape fields (`tools`, `tool_choice`,
  `response_format`, `seed`) are now defined once in `cache.js` and called by both paths, because
  adding them one at a time is exactly how the two drifted apart.
- **Security**: the local-embeddings dependency was originally wired
  through `@xenova/transformers`, which pulls a critical CVE
  (`protobufjs` < 7.5.5, CVSS 9.8, arbitrary code execution) via
  `onnxruntime-web` — shipped to every installer regardless of the
  feature flag. Swapped to `@huggingface/transformers` (same
  `pipeline()` API, patched `protobufjs`) before this ever reached a
  release.
- **Security**: the OpenTelemetry SDK's initial dependency versions
  pulled a tree of vulnerable transitive `@opentelemetry/*` packages
  (23 findings, 3 high — including a real DoS in `propagator-jaeger`'s
  header parsing) — bumped to the `^0.222.0` line before release,
  verified compatible against a real OTLP-shaped receiver.
- **`package.json`'s `"files"` array** was missing `coalescing.js`,
  `guardrails.js`, and `pii.js` (added across steps this array wasn't
  updated for) — a fresh `npm install` of this version would have
  crashed with `Cannot find module` the moment any of them was
  required. Caught and fixed before ever shipping; verified end-to-end
  by packing the real tarball and requiring it from a clean install.
- A coalesced request's own status code could leak the internal
  retry-bookkeeping code instead of the contractually-fixed 502, and a
  static config error (missing key, unsupported model) could pollute
  provider-health metrics as if it were a live failure — both
  introduced by coalescing's dispatch wiring, both fixed before this
  release with regression coverage.

## [1.3.1] - 2026-09-05

### Fixed
- **Reliability**: `app.set('trust proxy', 1)` — any deployment behind
  a reverse proxy/load balancer (nginx, Traefik, Render, Heroku, ...)
  forwards the real client IP via `X-Forwarded-For`. Express's own
  default (trust proxy unset) made `express-rate-limit` refuse that
  header outright, throwing `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` on
  every request through a rate-limited route with no custom
  `keyGenerator` (`/stats`, `/dashboard/data`). Not fatal to the
  request, but it meant per-IP rate limiting was keyed off the proxy's
  own IP for every caller instead of each real client — brute-force/
  abuse limiting was effectively shared across all callers rather than
  per-caller. Found running this in production behind a single-hop
  proxy.
- `metrics.record()` now returns the underlying Postgres INSERT promise
  instead of discarding it, so tests/scripts can `await` it. Request
  paths still ignore the return value, so it stays fire-and-forget for
  them — a metrics write must never be the reason a real request fails
  or slows down.

## [1.3.0] - 2026-09-03

### Added
- `metrics.pruneScopedOlderThan(scope, days)` — scope-isolated cleanup:
  deletes one scope's records older than `days` (Postgres backend),
  leaving every other tenant's history untouched. This is the primitive
  a per-tenant retention policy needs. Throws on a `null`/`undefined`
  scope (fail-closed), and is a documented no-op on the JSONL file
  backend (scopes share per-day append-only files). The global
  `pruneOlderThan(days)` is unchanged.

## [1.2.0] - 2026-09-02

### Added
- `configure({ authenticate, resolveProviderKey, rateLimitKeyGenerator })`
  — an opt-in extension point for embedding `cachegate` behind real
  multi-tenant auth, per-caller provider keys, or per-caller rate
  limiting, instead of forking `server.js` to get there. Every default
  is exactly today's single-tenant, unconfigured behavior — a
  self-hosted deployment that never calls `configure()` is unaffected.
  See `server.js`'s own `seams` object for the shape of each override.
- `GET /health` and `GET /stats` responses are unchanged for an
  unconfigured deployment, but every cache/metrics/routing function now
  accepts an optional leading `scope` argument for library consumers
  that call them directly (`cache.get`, `metrics.record`,
  `router.pickCandidate`, etc.) — `null`/omitted is byte-identical to
  before this existed.

### Fixed
- **Reliability**: `isConnected()` now checks Redis's `isReady` instead
  of `isOpen`. In node-redis v4, `isOpen` stays `true` through an
  entire automatic-reconnect loop after a live connection drops — a
  Redis outage used to leave every cache read/write queueing commands
  on a dead socket instead of failing open immediately.
- **Reliability**: a metrics-store failure (e.g. a Postgres blip on a
  Postgres-backed deployment) no longer crashes the process. Previously
  an unguarded `await` in the routing decision, `GET /stats`, and
  `GET /dashboard/data` could produce an unhandled promise rejection —
  Express 4 doesn't route those to error-handling middleware, so
  Node's default was to crash the whole process, taking every other
  in-flight request down with it. Routing now degrades to cost-only
  ranking on a metrics-store failure instead of erroring.
- **Security**: the `/v1` rate limiter now runs *before* the internal-key
  check, so an unauthenticated brute-force attempt against the key is
  counted and throttled instead of bypassing the limiter entirely.
  Internal-key comparison is constant-time.
- **Security**: `GET /health` (public, unauthenticated) no longer
  reports which providers have a key configured or which routing
  tiers/strategy are active — moved to `GET /stats`, which already
  requires the internal key.
- **Correctness**: the exact-match cache key now includes
  `response_format`, so two requests identical except for
  `response_format` no longer share a cache entry (a `json_object`
  response could previously be served to a plain-text caller).
- A provider needs a configurable minimum number of recent requests
  (`ROUTER_HEALTH_MIN_SAMPLES`, default 5) before its error rate can
  mark it unhealthy — a single unlucky request no longer bounces a
  provider out of rotation.
- Every semantic-cache embedding call now has a hard timeout
  (`EMBEDDING_TIMEOUT_MS`, default 5000ms) — a hung embedding provider
  used to stall the entire request path, not just semantic caching.

## [1.1.0] - see git history

Everything before this point is tracked in this repository's own
commit history (each sync commit names the source monorepo commit it
mirrors) rather than reconstructed here after the fact.
