# cachegate

[![Tests](https://github.com/iDebunk/cachegate/actions/workflows/test.yml/badge.svg)](https://github.com/iDebunk/cachegate/actions/workflows/test.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

A self-hostable, OpenAI-compatible proxy that routes LLM requests to the
cheapest currently-healthy provider, caches responses both exactly and
semantically, and tracks cost and latency per call.

## Why this instead of LiteLLM / Portkey / OpenRouter?

Those are all excellent, and this doesn't try to out-feature them (140+
providers, a huge ecosystem, hosted enterprise plans). The niche this
fills instead:

- **Self-hosted first** — your prompts and provider keys never leave
  your own infrastructure. No account, no telemetry, no hosted
  dependency to go down.
- **Semantic cache included**, not just exact-match — most lightweight
  self-hosted options only hash-match identical requests. (LiteLLM does
  now ship a more sophisticated vector-indexed semantic cache than this
  project's brute-force cosine scan — stated plainly, not glossed over;
  see "Two kinds of cache hit" below for what this one actually does.)
- **Node.js-native (plain JavaScript, no build step)** — most comparable
  gateways are Python; this fits directly into a JS/TS stack with no
  cross-language bridge.
- **Small and embeddable** — a handful of files, no framework beyond
  Express, easy to read end to end and drop into an existing app's own
  backend rather than standing up a separate service.
- **Honest numbers.** Caching alone typically saves 20-45% on LLM spend;
  add routing and well-tuned traffic can reach 47-90%. Not the inflated
  86-95% figures some vendors quote — real ranges, from real benchmarks.

## What this is NOT

- **Not a hosted service.** There's no cloud offering, no login, no
  billing, no multi-tenant key custody here — this is the engine you
  run yourself. This project intentionally doesn't ship the pieces (billing,
  multi-tenant key custody, a login system) that a competing hosted
  offering would need, and isn't looking for PRs that add them (see
  `CONTRIBUTING.md`'s scope note) — not because the license forbids it
  (MIT permits exactly that — see `LICENSE`), but because it's not what
  this project is for.
- **Not a 140-provider gateway.** Four providers today — Anthropic, OpenAI,
  DeepSeek and OpenRouter (the last one fronting many vendors behind a single
  key). No Gemini, no Groq, no local models yet; see "Features" below for the
  honest current gap against a wider pitch.
- **Not a vector-indexed semantic cache** (yet) — see "Two kinds of
  cache hit" for the real, disclosed scale limit.

The last two are real gaps worth a PR. The first is a boundary, not a
gap — see `CONTRIBUTING.md` before opening one for it.

## Run it

**Zero-clone** (once published to npm — see `OPEN_SOURCE_ROADMAP.md` step 17):
```bash
npx cachegate
```
Reads config from `.env` in the current directory by default, same as
every other option below. Pass `--env-path <file>` (e.g. `npx cachegate
--env-path ./router/.env`) to point it at a `.env` anywhere else instead
— see "Wiring this into your app" below for why that's useful.

**Standalone** (this repo on its own):
```bash
git clone <this-repo-url>
cd <repo-directory>
npm install
```

**Embedded** (copied into an existing app's own backend, alongside its
other services): copy this directory into your project, then run the
same commands from inside it.

```bash
npm install
```

**Docker:**
```bash
docker build -t cachegate .
docker run -p 4000:4000 --env-file .env cachegate
```
Or skip building it yourself — pre-built images are published on both
GHCR and Docker Hub, kept in sync, either works the same:
```bash
docker pull ghcr.io/idebunk/cachegate:latest
# or
docker pull docker.io/shipman/cachegate:latest
```
The image runs as a non-root user, and its `HEALTHCHECK` calls the same
`GET /health` endpoint documented below — `docker ps` shows `healthy`/
`unhealthy` once the container's been up for a few seconds. **Redis is
not bundled in the image** — point `REDIS_URL` in your `.env` at an
existing Redis instance (a sibling container on the same Docker
network, or a managed one); without it the exact-match and semantic
caches are disabled cleanly (see "Features" below), not a startup
failure.

Create or edit your local `.env` file (do **not** overwrite an existing one):

```text
PORT=4000
MODEL_ROUTER_INTERNAL_KEY=your-random-internal-key
ANTHROPIC_API_KEY=your-real-key-here
# Optional - any one of these unlocks that provider's models:
# OPENAI_API_KEY=your-openai-key-here
# DEEPSEEK_API_KEY=your-deepseek-key-here       # models: deepseek-flash, deepseek-v4-pro
# OPENROUTER_API_KEY=your-openrouter-key-here   # models: any vendor/model id, e.g. meta/llama-3-70b
# REDIS_URL=redis://localhost:6379
```

See `.env.example` for the full list of options (semantic cache
tuning, routing strategy, metrics storage, rate limits) — the model
itself is named per-request in the API call, not configured here.

`MODEL_ROUTER_INTERNAL_KEY` is required - the server refuses to start
without it, on purpose (see "Auth" below). For a throwaway local
instance only, you can skip it and set `ALLOW_INSECURE_LOCAL_DEV=true`
instead.

```bash
npm start
```

`.env` is gitignored. `.env.example` is only a reference template.

## Wiring this into your app

**cachegate works with any language, not just Node/JS.** It's a plain
HTTP API (`POST /v1/chat/completions`) - your app calls it exactly the
way it already calls Anthropic or OpenAI directly, just pointed at a
different URL. Python, Go, Rust, Swift, curl, a mobile app - if it can
make an HTTP request, it can use cachegate. The only place Node.js is
ever required is the one folder cachegate's own process runs from -
never the app calling it.

**`MODEL_ROUTER_INTERNAL_KEY` is not a key this project ships with.**
It's a secret *you* generate (`openssl rand -hex 32`, a password
manager, anything random) and put in cachegate's own `.env`. Its only
job is stopping a stranger who reaches your running instance from
spending your real Anthropic/OpenAI budget for free. Your app then
sends that same value back as `Authorization: Bearer <your-key>` on
every request — think of it the same way you'd think of a database
password for a service you're standing up, not something built in.

**cachegate's `.env` is separate from your app's own `.env`.** It has
nothing to do with your app's database URL, its own auth secrets, or
anything else your app already configures — mixing them into one file
risks real collisions (if your app already uses `PORT` for its own
server, for instance). Where that `.env` actually needs to live depends
on how you're running it:

- **`npx cachegate` / a standalone clone**: by default, reads `.env`
  from whatever directory you run the command *from* - not a fixed path
  tied to the installed package. Run it from a dedicated folder made
  for this purpose, rather than your app's own project root - otherwise
  you'll either get a confusing "won't start" if there's no `.env`
  there, or it'll silently pick up whatever unrelated `.env` happens to
  already be in that folder. **Or skip the folder-matching entirely**:
  `npx cachegate --env-path ./router/.env` reads from wherever you point
  it, regardless of where you're standing - useful for a `package.json`
  script (`"start:router": "npx cachegate --env-path ./router/.env"`),
  CI, or running it from your project root without ever `cd`-ing into
  the colocated subfolder below.
- **Docker**: `docker run --env-file .env ...` - the file lives on the
  host wherever you run that command; it's injected only into
  cachegate's own container, never shared with anything else.

**Two ways to place it - pick based on how you want to deploy, not
based on what language your app is written in:**

| | Where it lives | What your app needs |
|---|---|---|
| **Standalone** | Its own server, its own repo entirely | Nothing - any language, calls it over HTTP like any other service |
| **Colocated** | A subfolder inside your own repo (e.g. `your-app/router/`) | Nothing - only that one subfolder needs Node/npm installed |

Both are the exact same mechanism underneath - `npx cachegate` (or a
clone, or Docker) running as its own standalone process with its own
`.env`, listening on its own port. The only difference is where you put
the folder. Pick **standalone** if cachegate should be one shared
service serving multiple apps (or you'd rather manage it as its own
deployable thing). Pick **colocated** if you want everything - your app
plus its router - in one repo, one place to look, no second project to
maintain (this is exactly how this router lives inside at least one
production app's own monorepo today).

**Reaching it once it's running:**
- Same machine, calling app not containerized: `http://localhost:4000`.
- Both sides in Docker: put both containers on one Docker network (a
  `docker-compose.yml` does this automatically) and reach it by service
  name, e.g. `http://cachegate:4000` - Docker's own internal DNS handles
  the rest.
- Genuinely separate hosts: put cachegate behind a reverse proxy
  (Caddy/nginx/Traefik) for HTTPS rather than exposing its raw port to
  the internet directly.

## Usage

Direct dispatch - name a specific provider's model, same as calling that
provider yourself. The provider is chosen from the model name: `claude-*` ->
Anthropic, `gpt-*`/`o1*`/`o3*` -> OpenAI, `deepseek-*` -> DeepSeek, and
`vendor/model` -> OpenRouter.

```bash
curl http://localhost:4000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your-random-internal-key" \
  -d '{
    "model": "claude-sonnet-4-5-20250929",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "Say hello"}]
  }'
```

Same call against DeepSeek or OpenRouter - only the `model` changes:

```bash
  -d '{"model": "deepseek-flash", "messages": [{"role": "user", "content": "Say hello"}]}'
  -d '{"model": "meta/llama-3-70b", "messages": [{"role": "user", "content": "Say hello"}]}'
```

Routed dispatch - name a capability tier instead, and the router picks
the cheapest currently-healthy provider for it:

```bash
curl http://localhost:4000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your-random-internal-key" \
  -d '{
    "model": "router:fast-cheap",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "Say hello"}]
  }'
```

`GET /stats` (auth required) lists the configured tiers and the active
routing strategy, alongside which providers have a key configured -
security-review finding (2026-09-02): this used to live on the PUBLIC
`GET /health` instead, world-readable internal routing configuration
with no reason to be. Tiers are defined in `router.js`
(`DEFAULT_TIERS`) and can be overridden per deployment via the
`ROUTER_TIERS_JSON` env var; the strategy is `ROUTER_STRATEGY` (`cost` /
`latency` / `latency-guarded-cost`, default `cost`) - see "Where this
leaves things" below for what each one actually does.

Streamed dispatch - add `"stream": true` to either form above and get
back SSE chunks instead of one JSON body (see "Streaming" below for
scope):

```bash
curl -N http://localhost:4000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your-random-internal-key" \
  -d '{
    "model": "claude-sonnet-4-5-20250929",
    "max_tokens": 1024,
    "stream": true,
    "messages": [{"role": "user", "content": "Say hello"}]
  }'
```

## Auth

Every `/v1/*` and `/stats` request needs `Authorization: Bearer
<MODEL_ROUTER_INTERNAL_KEY>`. If the key isn't set, the server refuses
to start at all rather than falling open - an earlier version treated a
missing key as "no auth enforced," which is exactly the kind of thing
that turns into an unauthenticated proxy sitting in front of real
provider API keys the moment someone forgets to set it. Set
`ALLOW_INSECURE_LOCAL_DEV=true` to explicitly opt into running with no
auth, for local development only.

## Features

- OpenAI-compatible `/v1/chat/completions` endpoint - direct dispatch to
  a named provider model, or routed dispatch via a `router:` capability
  tier (cheapest currently-healthy candidate, by estimated cost; see
  `router.js`). "Unhealthy" means a recent error rate of 50% or higher
  over that provider's own rolling request window - but only once it has
  at least `ROUTER_HEALTH_MIN_SAMPLES` (default 5) recent requests to
  judge from; below that, a provider is always treated as healthy, so a
  single unlucky request (1/1 or 1/2 errors) can't bounce it out of
  rotation on noise alone.
- **`stream: true` works** for plain text content, on both providers,
  including replaying a cache hit (exact or semantic) as a stream so a
  streaming caller still gets the caching benefit. See "Streaming"
  below for the real scope boundary (tool-call streaming isn't
  included) and the cost-tracking detail it depends on.
- Four providers: Anthropic, OpenAI, DeepSeek and OpenRouter. (Not yet:
  Gemini, Groq, local models - still a real gap against a wide-gateway pitch,
  just a smaller one.) Adding another is deliberately cheap now: one module
  under `providers/` plus a line in `providers/index.js` - every dispatch
  path, the model-name detection and the "which key is missing" error all read
  from that registry rather than hardcoding a pair.
- **DeepSeek pricing is time-aware.** DeepSeek bills input in two tiers (cache
  hit vs miss) and every rate has a peak and an off-peak value, so its cost
  estimates - and therefore cost-based routing - reflect the current billing
  window instead of a single flat rate. Opting into DeepSeek is also the one
  place where prompt caching is billed this aggressively, so `cost_usd` on
  those requests can be dramatically lower than the token count suggests.
- Redis-backed exact-match response cache by content hash - the first,
  free, zero-risk check on every request.
- A semantic cache on top of it, for near-duplicate prompts the exact
  hash can't catch (a paraphrase, reordered context). Requires
  `OPENAI_API_KEY` (the only embedding backend right now, regardless of
  which provider actually answers the chat request) and Redis; disabled
  cleanly if either is missing. Tool-calling requests are never
  semantically cached (see `semanticCache.js`). `GET /health` reports
  `semantic_cache_enabled`; `GET /stats` reports exact and semantic hit
  rates **separately**, not blended - see "Two kinds of cache hit"
  below for why that distinction matters.
- **A split limitation, stated plainly:** a *single-paragraph* prompt under the embedder's window that
  carries a shared body and a short question on one line can still match a different question - the
  splitter cannot see where the question begins, so this residual remains (the value test's real
  workloads measure how often).
- Per-request cost and latency tracking, persisted to a local JSONL log
  (`metrics.js`) so routing decisions and `GET /stats` have real
  history to work from, not just a number thrown away after each
  response.
- Rate limiting on `/v1/*` (`RATE_LIMIT_MAX` requests per
  `RATE_LIMIT_WINDOW_MS`, defaults 300/60s) - this proxy sits in front of
  paid, metered keys, so an unbounded client has no ceiling otherwise.
- `GET /health` for monitoring (public, no auth - deliberately minimal:
  process/dependency status only, no provider or routing configuration)
  and `GET /stats` for a quick record-count-windowed aggregate snapshot,
  plus the configured providers/tiers/strategy (auth required).
- **A cost dashboard** at `GET /dashboard` - a static page (no auth
  itself; its own JS asks for the internal key and stores it in
  localStorage, then calls the authenticated data endpoint below) with
  KPI tiles, cost-over-time, requests-by-outcome, and cost-by-provider
  charts, a 7/14/30-day range picker, a table-view twin for every chart,
  and a toggleable 30-second auto-refresh (paused while the tab isn't
  visible). Backed by `GET /dashboard/data` (auth required), which computes
  everything from one calendar-windowed pass over the metrics log so the
  tiles, charts, and provider table can never disagree with each other.
  See "Two kinds of cache hit" below and "Cost dashboard" further down
  for the real tradeoffs and limitations.
- Automated tests (`npm test`, Node's built-in test runner) covering
  auth, request validation, routing decisions (including the unhealthy-
  provider fallback), and the metrics store. They don't call a real
  provider API - that needs live keys and real spend, out of scope for
  this suite.
- **Guardrails - PII redaction and prompt-injection detection**, both
  off by default (opt-in, zero behavior change until you set an env
  var). Runs pre-dispatch, before either cache lookup, so redacted
  content is what gets cached and a blocked request never reaches a
  provider:
  - `GUARDRAILS_PII_REDACTION=true` - pattern-based detection +
    redaction for emails, phone numbers, SSNs, credit card numbers
    (shape + Luhn checksum), and common vendor API-key/secret shapes
    (`pii.js`). Never surfaces the actual matched value anywhere, even
    internally - only a `{type, count}` summary.
  - `GUARDRAILS_ENABLED=true` - heuristic prompt-injection detection
    (instruction-override, system-prompt-leak, role-play jailbreak,
    "developer mode", DAN, "no restrictions" framing - `guardrails.js`).
    Default action on a hit is `flag` (logged, request still proceeds) -
    heuristics false-positive, so auto-blocking real traffic isn't the
    default. Set `GUARDRAILS_INJECTION_ACTION=block` to reject a
    detected attempt with `403` instead.

## Two kinds of cache hit - why they're reported separately

An **exact** hit means this exact request (same model, same messages,
same params) was seen before - the cached response is guaranteed
correct for it. A **semantic** hit means a *different* request scored
above a similarity threshold against something cached before - the
router's best guess that they want the same answer, not proof they do.
Blending those into one "cache hit rate" number is exactly the failure
mode this project's own market research flagged in vendor marketing:
inflated headline hit-rate claims that don't hold up against real
production numbers. `GET /stats` reports `cache_hit_rate.exact`,
`.semantic`, and `.combined` as three separate numbers so nobody has to
take that on faith.

Practical tradeoff worth stating plainly: the semantic cache is not
free to run. Every request that misses the exact cache costs one
embedding call to check the semantic cache (`SEMANTIC_CACHE_THRESHOLD`,
default `0.93`, tunable) - whether or not it finds a match - plus
another embedding call to store the eventual answer. That's real cost
and latency on every miss, in exchange for a chance at skipping a much
larger completion call on a future near-duplicate. It's worth it when
near-duplicate traffic is common; it's pure overhead when it isn't. Set
`SEMANTIC_CACHE_ENABLED=false` to disable it outright while keeping the
exact-match cache and `OPENAI_API_KEY` for other things.

Both embedding calls carry a hard timeout (`EMBEDDING_TIMEOUT_MS`,
default 5000ms) - they sit on the hot request path of every cache miss,
so a hung embedding provider degrades to "skip semantic caching for this
request" instead of stalling chat traffic that has nothing to do with
OpenAI (an Anthropic-only request still needs an embedding call to check
the semantic cache).

Storage is a plain Redis list per model, capped at
`SEMANTIC_CACHE_MAX_CANDIDATES` (default 200) - a lookup does a
brute-force cosine-similarity scan over that list in Node, not an
indexed vector search. No RediSearch or vector-search Redis module is
assumed (most self-hosted Redis, including Render's managed Redis,
doesn't have one). That's fine at single-instance, self-hosted volume;
it is not built to scale past that cap. See `semanticCache.js` for the
full reasoning.

### Forcing a fresh answer - the per-request cache bypass

A caller who wants a fresh answer can ask for one per request, with the header
`X-Cachegate-Off: 1` (`true` / `yes` / `on` also work). The request skips both
caches - no exact lookup, no semantic lookup (so no embedding call), no write to
either - and goes to the provider with the same key and the same payload. Absent
or any other value, nothing changes. There is no environment gate: a caller who
needs a miss can already force one by changing a character of the prompt, so the
header exists to make that explicit and measurable, not to protect anything.

It is per request, not per server, so a mixed workload can send both paths
through the same router and the same key - which is how cachegate's own value
test measures "with" and "without" without a second base URL or a second key.

A cache-off request also stays out of request coalescing: concurrent identical
requests normally share one provider call, but a cache-off request always gets
its own dispatch and never leads or joins a shared one. Without that, the
"without" half could be served by a caching call (or a normal request could
inherit a result that is never cached), and the comparison above would no longer
be a comparison.

## Provider prompt caching + Cachegate's own cache - compounding, not fighting

Anthropic and OpenAI both have their own prompt-caching feature,
separate from anything in this project - a KV-cache the provider
itself keeps for a repeated, unchanging prefix (a long system prompt,
a set of few-shot examples, a big shared document) so it doesn't get
reprocessed on every call. It's easy to assume that overlaps with
Cachegate's own exact/semantic cache and picking one means giving up
the other. It doesn't - they solve different problems, and used
together they compound:

- **Cachegate's cache is checked FIRST, before any provider is ever
  called.** An exact or semantic hit costs `$0` and involves the
  provider not at all - strictly better than even a heavily-discounted
  cached-prefix rate, because there's no completion call at all.
- **Provider-level prompt caching only ever matters on a genuine
  Cachegate miss** - a request different enough (in its varying tail)
  that it doesn't match anything cached, but sharing a long, unchanging
  prefix (system prompt, few-shot examples) with other misses that came
  before it. That's the case Cachegate's own cache structurally can't
  help with - the *tail* differs, so the request as a whole is a miss -
  but the provider's own cache can still skip reprocessing the shared
  *prefix*, cutting cost and latency on every one of those misses.

**This already works transparently - no cachegate code change
needed.** `providers/anthropic.js` and `providers/openai.js` both
forward your `messages`/`system`/`tools` fields through to the
provider's SDK as-is; neither reshapes message content or strips
unrecognized properties from it. Concretely:

- **Anthropic**: mark the unchanging part with
  `cache_control: {"type": "ephemeral"}`, same as you would calling
  Anthropic directly - on the system prompt, on a tool definition, or
  on a specific content block within `messages`. Whatever object you
  put there reaches `client.messages.create()` unchanged.

  ```bash
  curl http://localhost:4000/v1/chat/completions \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer your-random-internal-key" \
    -d '{
      "model": "claude-sonnet-4-5-20250929",
      "max_tokens": 1024,
      "messages": [
        {
          "role": "system",
          "content": [
            {
              "type": "text",
              "text": "<...your long, unchanging system prompt / few-shot examples...>",
              "cache_control": {"type": "ephemeral"}
            }
          ]
        },
        {"role": "user", "content": "This part changes on every call."}
      ]
    }'
  ```

  Anthropic's own docs are the source of truth for the minimum
  cacheable prompt length (model-dependent) and the 5-minute default
  TTL - this project doesn't set or override either.

- **OpenAI**: fully automatic, no request changes at all. Once a
  prompt's shared prefix is long enough (OpenAI's own current
  threshold; see their docs, not repeated here since it's a number
  they control and could change), OpenAI caches it on their side by
  default - the exact same `messages` array you're already sending
  through `providers/openai.js` unmodified is what makes this work, or
  not, entirely on their end.

**One thing worth watching, specific to Cachegate's own exact cache:**
`cache.buildCacheKey()` hashes your `messages` (and `tools`) as given -
a `cache_control` block is just another property on a content object,
and it participates in that hash like anything else. Two requests that
are otherwise identical but differ only in whether `cache_control` is
present will land in **different** Cachegate exact-cache entries -
Cachegate doesn't know the extra field is caching metadata, it's just
part of the request shape. Not a bug, just a consequence of exact
meaning exact: keep `cache_control` usage *consistent* across calls
for the same logical prompt (always include it, or never) rather than
sometimes adding it, or you'll needlessly fragment Cachegate's own
cache into two variants of what should be one entry.

**If `GUARDRAILS_PII_REDACTION` is on** (see "Features" above): PII
redaction only ever rewrites a content block's `text` field in place -
`cache_control` and every other property on that block pass through
untouched. Redaction changing the *text* of a normally-stable shared
prefix would still be an unusual thing to have happen (a system prompt
containing PII isn't a common shape), but if it ever does, the
redacted version is what both Cachegate's cache key and the provider's
own cache lookup see - consistently, on every call, not just some.

## Streaming

`stream: true` forwards a real, incremental, token-by-token response
from either provider, framed as OpenAI-compatible SSE chunks
(`data: {...}\n\n`, ending `data: [DONE]\n\n`). A few things worth
knowing:

- **Scope: plain text content only.** `stream: true` combined with
  `tools` is rejected with a clear 400 rather than attempted -
  accumulating partial tool-call JSON arguments across chunks (possibly
  more than one call in flight at once) is a genuinely separate, harder
  problem. Send `stream: false` for tool-calling requests.
- **A cache hit still streams.** Both the exact-match and semantic
  caches are checked before dispatching to a provider, same as the
  non-streaming path; a hit is replayed as SSE (one delta chunk with the
  whole cached answer, since it was never generated token-by-token to
  begin with) rather than forcing a streaming caller onto the slow path
  just because it asked for `stream: true`.
- **Cost tracking on a streamed OpenAI response requires asking for
  it.** OpenAI only includes token-usage data on a stream at all when
  the request explicitly sets `stream_options: {include_usage: true}` -
  without it, a streamed response has NO usage data, which would
  silently make `cost_usd` wrong (stuck at 0) for every streamed OpenAI
  call. `providers/openai.js` sets this automatically; it's called out
  here because it's exactly the kind of easy-to-miss detail that quietly
  breaks the cost accounting this whole project exists for.
- **A client disconnect aborts the upstream call.** If the caller goes
  away mid-stream, an `AbortController` cancels the in-flight provider
  request rather than continuing to pay for tokens nobody will read.
- **A mid-stream provider error can't become an HTTP error status** -
  SSE headers are already sent by the time a provider error could occur.
  It arrives instead as an in-band `data: {"error":{"message":"..."}}`
  frame followed by `[DONE]`, which is the honest signal a streaming
  client can actually observe, rather than an unexplained connection
  close.

## Cost dashboard

`GET /dashboard` is a real, working page - not a mockup - built as
static HTML/CSS/vanilla JS with inline SVG charts, no external chart
library or build step, consistent with this project's lightweight
positioning. A few things worth knowing before relying on it:

- **The internal key lives in the browser's localStorage.** The
  dashboard page asks for `MODEL_ROUTER_INTERNAL_KEY` once and stores it
  there for convenience, the same bearer-token model every other
  authenticated endpoint here already uses - there's no separate
  per-user account system, because this is a single-operator,
  self-hosted admin tool, not a multi-tenant product. If that key leaks
  from a shared/public machine's browser storage, treat it as
  compromised and rotate it.
- **Auto-refresh polls; it doesn't push.** The "Auto-refresh" checkbox
  (on by default, preference kept in localStorage) re-fetches
  `GET /dashboard/data` every 30 seconds, paused while the tab isn't
  visible (`document.hidden`) and firing immediately when it becomes
  visible again. There's no server push/websocket here - a viewer
  watching in real time still only sees whatever changed in the last
  poll, not the instant it happened.
- **"Requests by outcome" folds errors into whichever bucket they'd
  otherwise land in**, rather than giving errors their own stacked
  segment. A 4th visual series was worse than the alternative: the error
  count for each day is still fully available, both in that chart's
  hover tooltip ("N of the misses errored") and in its table view, plus
  precisely per-provider in the "Provider health" table and the
  dedicated "Error rate" KPI tile - nothing is hidden, it's just not a
  4th color competing with the three that actually matter most.
- **`GET /stats` and `GET /dashboard/data` intentionally use different
  windows.** `/stats` windows by the last N raw log *records* (a quick
  curl-able snapshot); `/dashboard/data` windows by *calendar days* (so
  its date-range picker means what it says). They will not show
  identical numbers for "the same" range, because they're not measuring
  the same thing - see the code comments in `server.js` if that's ever
  confusing.
- The charts are original inline SVG (no canvas, no external library),
  built to the same practical bar - visible legends, hover tooltips
  reachable by pointer, a table-view twin for every chart so no value is
  color-only or hover-only, light/dark via `prefers-color-scheme`, a
  categorical palette checked for colorblind-safe separation.

## Where this leaves things (known gaps, stated plainly)

- **Tool-call streaming isn't built.** Plain text streams end-to-end;
  `stream: true` combined with `tools` is rejected with a clear error
  rather than attempted (see "Streaming" above for why). Tool-calling
  requests need `stream: false` for now.
- **Routing has three strategies, not a blended score - `ROUTER_STRATEGY`
  (default `cost`).** A weighted cost/latency formula would look more
  sophisticated but would really just be a made-up tradeoff this router
  has no basis for choosing on the deployer's behalf, so instead there
  are three simple, exactly-stated options:
  - `cost` (default, unchanged from before) - cheapest healthy candidate
    in the tier, full stop.
  - `latency` - fastest healthy candidate by recent average latency,
    full stop; cost only breaks a tie (most often when there's no
    latency history yet for either candidate).
  - `latency-guarded-cost` - cheapest healthy candidate, EXCLUDING any
    candidate whose recent average latency is more than
    `ROUTER_LATENCY_GUARD_MULTIPLIER` (default 3x) slower than the
    fastest known healthy candidate. A candidate with no latency history
    yet is never excluded by the guard. This is the one genuinely
    "latency-aware" option that still keeps cost as the primary signal -
    a guard rail against picking something dramatically slower to save a
    fraction of a cent, not a full re-ranking. With no latency data at
    all yet, it degrades to plain `cost`.

  `GET /stats` reports the active strategy (`routing_strategy`); a
  decision's `reason.strategy` and `reason.latencyGuardExcludedACandidate`
  say which one ran and whether the guard actually did anything, same
  transparency style as the rest of the routing decision. Tier
  membership is still the deployer's quality-floor decision (see
  `router:frontier` below) - strategy only decides ranking *within*
  whatever tier was requested. If a deployment needs one specific model
  regardless of price or speed, name that model directly instead of a
  `router:` tier.
- The `router:best` → `router:frontier` rename (still relevant context):
  a tier named "best" implied quality-aware selection that the code
  never actually did, so it silently picked whichever candidate was
  cheaper. The deployer decides which models belong in a tier (that's
  the quality floor); the router's job is ranking within it, by
  whichever strategy above is configured.
- **Metrics storage is JSONL by default, Postgres if you set `DATABASE_URL`.**
  Unset, it's local, rotated-by-UTC-day JSONL files
  (`metrics-YYYY-MM-DD.jsonl`) - fine for a standalone deployment with
  no database of its own, but ephemeral on most hosts (a restart/
  redeploy wipes a container's own filesystem). Set `DATABASE_URL` to a
  real Postgres connection string and every metrics function
  transparently reads/writes there instead - a real embedded deployment
  can point this at its own already-provisioned database rather than
  standing up a separate one just for cost history.
  Same public API either way (`record`/`readRecent`/`providerStats`/
  `rangeSummary`/`pruneOlderThan`); nothing outside `metrics.js` needs
  to know or care which backend is actually running. Retention is the
  same story regardless of backend: nothing is deleted automatically by
  default reasoning, but `pruneOlderThan(days)` is now actually wired up
  (a scheduled job in `server.js`, `METRICS_RETENTION_DAYS`, default 90
  - matching `/dashboard/data`'s own longest supported range) rather than
  existing but never being called.
- **The semantic cache needs OPENAI_API_KEY regardless of which
  provider actually serves the chat request** - it's the only embedding
  backend implemented. An Anthropic-only deployment gets exact-match
  caching but not semantic caching unless it also configures an OpenAI
  key purely for embeddings.
- **The dashboard's internal-key gate is convenience, not a real auth
  system** - see "Cost dashboard" above. Fine for a single self-hosted
  operator; not a substitute for real per-user accounts if this ever
  needs multiple people with different access levels. If you're
  embedding this inside an app that already has its own login, the
  clean pattern is to add a thin authenticated route on YOUR OWN backend
  that relays `GET /dashboard/data` to your signed-in users, gated by
  your own auth - so the router's shared secret never has to reach a
  browser at all. This page's own `GET /dashboard` is unchanged and
  still works standalone either way (useful for checking the router's
  health independent of anything wrapping it).
- **Auto-refresh polls on a fixed interval (30s), not push-based.** The
  dashboard re-fetches `GET /dashboard/data` on a timer (visible in the
  "Auto-refresh" toggle and the "Updated Xs ago" text next to it),
  paused while the tab isn't visible and re-fetching immediately when it
  becomes visible again - there's no server-push/websocket, so a genuine
  real-time view isn't what this is. 30 seconds was picked as a
  reasonable balance for a cost dashboard, not tuned against any
  particular deployment's request volume.
