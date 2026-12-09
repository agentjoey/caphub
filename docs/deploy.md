# Deploy (Railway)

## Railway project

- Project: `Caphub`, id `fd170595-5a8f-4579-b09c-cb08894b3c19`
- Environment: `production`, id `8f95c499-edcb-4725-bc86-bb9132d61d78`

## Services

Service settings live in Railway (Config as Code is deprecated for new services): web → Dockerfile.web, sleep on, restart ON_FAILURE×5; worker → Dockerfile.worker, sleep off, restart ALWAYS. Region: `railway scale -s <service> asia-southeast1-eqsg3a=1` (Singapore, 1 replica).


| Service | Dockerfile | Port | Region | Replicas | Sleeping |
|---|---|---|---|---|---|
| `web` | `Dockerfile.web` (service setting) | `$PORT` (Next.js `start` script binds `-H 0.0.0.0 -p ${PORT:-3000}`) | Singapore (Asia Southeast) | 1 | on (if plan supports app sleeping) |
| `worker` | `Dockerfile.worker` (service setting) | none (background daemon, `npx tsx scripts/worker.ts --daemon`) | Singapore (Asia Southeast) | 1 | off (must stay running to poll the queue) |

Both services build from the same `node:24-slim` base images. Image builds are not verified locally on
this machine (Docker is not installed here); the Dockerfiles are verified indirectly — `npm ci` and
`npm run build` succeed from the committed lockfile, and `npx tsx scripts/worker.ts --dry-run` with no
env vars exits non-zero with a config error naming the missing variables (not a crash stack) — and the actual image
build is verified at the first Railway deploy.

## Environment variables

Each process validates only the variables it uses (`loadConfig(env, role)` in `lib/config.ts`); a
missing required variable fails startup with the names listed. Values are never committed; names match
`.env.example`. An empty value counts as unset.

`web` (Railway, role `web`):

- `DATABASE_URL`
- `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET` (default `caphub-objects`)
- `CF_ACCESS_AUD`, `CF_ACCESS_TEAM_DOMAIN`
- `PIPELINE` (pipeline new captures are queued for)
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_OWNER_CHAT_ID` — for the Mini App sign-in (`/api/mini/session`
  verifies Telegram's initData signature with the token and admits only the owner id). Without
  them every `/mini` path answers 401.

Not on `web`: provider keys, `TELEGRAM_ENABLED`.

`worker` (Railway, role `worker`):

- `DATABASE_URL`
- `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`
- `MINIMAX_API_KEY`, `DEEPSEEK_API_KEY`
- `TAVILY_API_KEY` — required when `PIPELINE` is `mixed` or `minimax_tavily`; if set, the worker can also run `mixed`/`minimax_tavily` runs under `PIPELINE=minimax`
- `GEMINI_API_KEY` — optional; used both for material-embedding lookups and for the Gemini video-understanding call on YouTube captures. Without it, a YouTube capture falls back to a metadata-only, forced-pending analysis.
- `YOUTUBE_API_KEY` — optional; a YouTube Data API v3 key restricted to that API, for fetching video metadata (title/channel/duration/description) ahead of the Gemini video call. Without it, the metadata fetch step fails and the video call still runs off the URL alone.
- `GEMINI_VIDEO_MODEL` — optional, defaults to `gemini-3.8-flash`; the Gemini model used for YouTube video analysis.
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_OWNER_CHAT_ID` — required when `TELEGRAM_ENABLED=true`
- `PIPELINE`, `VERDICT_AUTO_THRESHOLD`, `ANALYSIS_ENABLED`, `RETENTION_ENABLED`, `TELEGRAM_ENABLED`
- `WORKER_WAKE_PORT` — optional, defaults to `8787`; the private wake endpoint (see "Idle sleep" below).
- `WORKER_IDLE_POLL_MS` — optional, defaults to 3 hours (minimum 1 minute); how long the worker sleeps before checking the queue on its own.

Not on `worker`: `CF_ACCESS_AUD`, `CF_ACCESS_TEAM_DOMAIN`.

`web` optionally takes `WORKER_WAKE_URL`; on Railway it defaults to `http://worker.railway.internal:8787/wake` (the worker service's private address), so it only needs setting if the worker service is renamed or the port changes.

### Idle sleep (2026-10-12)

The worker no longer polls the database while idle. Polling every 2 s kept the Neon compute awake 24/7: 80 CU-hrs used in the first 11 days of October, against a free quota of 100 a month. Neon suspends the compute after 5 minutes without queries.

- **Busy:** the worker checks every 2 s.
- **Going to sleep:** after ~30 s with nothing to do, and once nothing is queued or running in `analysis_runs`, it logs `{"worker":"sleeping"}` and stops querying.
- **Waking:**
  - The `web` service POSTs to `worker:8787/wake` over Railway's private network after every server action and every `/api/captures` POST.
  - The Telegram loop wakes it in-process after handling updates.
  - It also wakes on its own after `WORKER_IDLE_POLL_MS`.
- **While asleep:**
  - The Telegram long poll keeps running; its offset is cached in memory, so an empty poll touches no database.
  - The notify push only runs after work was done.
  - The retention sweep runs daily rather than hourly.
- **Failures:**
  - If the wake endpoint can't start (the port is taken), the worker logs `{"wakeServer":"failed"}` and falls back to polling every 2 s.
  - A failed wake is logged on `web` as `{"event":"worker_wake_failed"}` and costs latency only: the run is picked up at the next self-wake.
  - If the embedding provider is failing, the worker sleeps only until its embed backoff expires, not for the full idle poll.
- **Scripts run from a laptop** (`backfill-*`, `import-v1`, `spike`) write to the database without waking the worker. After running one, redeploy or restart `worker`, or wait for its self-wake.

Local scripts (role `script`: `npm run migrate`, `npm run import:v1`, `npm run spike`):

- `DATABASE_URL` (owner connection string for `migrate`)
- `import:v1` additionally needs `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
- `spike report` optionally reads `SPIKE_PRICE_<PROVIDER>_IN` / `SPIKE_PRICE_<PROVIDER>_OUT` (USD per
  million tokens, e.g. `SPIKE_PRICE_MINIMAX_IN`); a provider without both shows cost `n/a`

`DATABASE_URL_READONLY` is local-only (vault-sync, sub-project 4) and is never set on Railway.

Planned initial values (per plan): `PIPELINE=minimax`, `ANALYSIS_ENABLED=false` (turned on later for the
spike), `RETENTION_ENABLED=true`, `TELEGRAM_ENABLED=false`.

`DATABASE_URL` on Railway is always the `caphub_v2_app` role connection string — never the Neon owner
connection string (see Migrations below).

## Migrations

Migrations run **locally only**, using the Neon owner connection string, never from Railway:

```bash
npm run migrate
```

This applies schema migrations (e.g. `001` creating `caphub_v2`) against the Neon `caphub` project's
main branch. After the schema exists, grant the app role access (run once, as owner):

```sql
CREATE ROLE caphub_v2_app LOGIN PASSWORD '<generated by Neon, not committed>';
GRANT USAGE ON SCHEMA caphub_v2 TO caphub_v2_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA caphub_v2 TO caphub_v2_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA caphub_v2 TO caphub_v2_app;
GRANT USAGE ON SCHEMA caphub TO caphub_v2_app;                -- read-only access for v1 import
GRANT SELECT ON ALL TABLES IN SCHEMA caphub TO caphub_v2_app;
```

Railway's `DATABASE_URL` is then set to the `caphub_v2_app` connection string via the dashboard (or
Railway MCP `set-variables`, with the Human supplying the password out-of-band).

## Rollback

Roll back a bad deploy by redeploying the previous successful deployment for the affected service in
the Railway dashboard ("Redeploy" on the prior deployment), rather than reverting git history. Both
`web` and `worker` are redeployed independently since they build from different Dockerfiles.

## Cost settings

- Both `web` and `worker`: replicas = 1.
- `web`: Railway app sleeping enabled where the plan supports it (idles when there is no traffic).
- `worker`: sleeping disabled. It must keep running to receive wakes, long-poll Telegram and sweep retention, but it leaves the database alone while idle (see "Idle sleep").

## M2.5 release

M2.5 adds scenarios, thumbnails, serials, and embeddings. Migrations `004` and `005` are additive
(new nullable columns/tables), so the order below is safe to run with the old code still live in
between steps, but do them in order — a couple of steps below exist specifically to close the gaps
that would otherwise open up during a rolling release:

1. **Apply migrations 004 + 005**, locally, with the Neon owner connection string (never from
   Railway — see Migrations above):
   ```bash
   npm run migrate
   ```
2. **Backfill scenarios and thumbnails** for cards that predate this release, via the worker
   service so it runs with `DATABASE_URL`/`S3_*`/`DEEPSEEK_API_KEY` already configured:
   ```bash
   railway run -s worker -- npx tsx scripts/backfill-scenarios.ts --apply
   railway run -s worker -- npx tsx scripts/backfill-thumbs.ts --apply
   ```
   Run without `--apply` first to preview `candidates`/`done`/`failed` counts. The scenario
   backfill clears `embedding`/`embedded_at` on every card it touches (see
   `scripts/backfill-scenarios.ts`), so the embed tick picks those cards up on its own afterward.
3. **Push/merge to `main`** — this auto-deploys both `web` and `worker`.
4. **Serial catch-up.** Old code (pre-Task-6) evaluated `nextval()` in the INSERT's `VALUES` list,
   so a card whose analysis run finished in the window between step 3's deploy starting and the
   `worker` image actually rolling over could be `verdict = 'keep'` but slip through without a
   serial if that window raced a re-run. After both services are confirmed live (Rollback section
   above has the dashboard check), close that gap with an idempotent, ordered catch-up — run as
   the Neon owner (or `caphub_v2_app`, which has `UPDATE` on the table) in a single `DO` block so
   each row gets the next serial in `created_at, id` order rather than in whatever order a
   multi-row `UPDATE ... RETURNING` would (non-deterministically) apply them:
   ```sql
   DO $$
   DECLARE r RECORD;
   BEGIN
     FOR r IN
       SELECT id FROM caphub_v2.capabilities
       WHERE verdict = 'keep' AND serial IS NULL
       ORDER BY created_at, id
     LOOP
       UPDATE caphub_v2.capabilities SET serial = nextval('caphub_v2.capability_serial') WHERE id = r.id;
     END LOOP;
   END $$;
   ```
5. **Confirm the embed tick has drained.** Should reach `0` within a few minutes of the backfills
   finishing (the worker loop polls every 2s while busy; the backfill scripts' writes don't wake it, so redeploy or `curl -X POST` its wake endpoint from another service if it is asleep):
   ```sql
   SELECT count(*) FROM caphub_v2.capabilities
   WHERE deleted_at IS NULL AND (embedding IS NULL OR embedded_at < updated_at);
   ```
6. **Smoke test** against the live `caphub.agentjoey.ai`:
   - Loading the site while logged out redirects to the Cloudflare Access login page.
   - `/library`, search `视频` — returns scenario/semantic-matched results, no server error.
   - Search `SKL-1` — resolves to the serial-numbered card directly.
   - Switch the UI language (zh ⇄ en) via the chrome switch — labels and dates re-render in the
     new locale without a full reload glitch.

## M3 release (Telegram interface)

M3 adds a Telegram bot as a second capture/search/decide surface. Migration `006` is additive
(a new table, plus a nullable column), so it's safe to run before the code deploy; the poll loop
and notify push stay off until `TELEGRAM_ENABLED=true` is set, so this can land as a normal
rolling deploy with the switch flipped afterward.

1. **Apply migration 006**, locally, with the Neon owner connection string (never from Railway —
   see Migrations above):
   ```bash
   npm run migrate
   ```
   This creates `caphub_v2.telegram_state` (the `getUpdates` offset, so a Railway restart of
   `worker` neither reprocesses nor skips updates) and adds `caphub_v2.analysis_runs.notified_at`
   (so a capture whose *first* analysis run fails — and therefore never gets a `capabilities`
   row — can still be pushed to Telegram and marked as pushed; see `lib/telegram/notify.ts`).
2. **Set the bot token and owner chat id** on the `worker` service, via the Railway dashboard (or
   MCP `set-variables`, with the Human supplying the token out-of-band — it is a secret and must
   never be printed or committed):
   - `TELEGRAM_BOT_TOKEN` — from @BotFather
   - `TELEGRAM_OWNER_CHAT_ID` — the numeric chat id `getUpdates`/`getMe` resolves for the owner;
     every update from any other chat id is silently ignored (see `lib/telegram/router.ts`)
3. **Push/merge to `main`** — this auto-deploys `worker` (and `web`, unaffected by this release).
   With `TELEGRAM_ENABLED` still unset/`false`, the worker logs
   `{"telegram":"poll-loop-not-started-for-mode", ...}` only in `--once`/`--dry-run` modes and
   simply never builds the Telegram wiring in `--daemon`, so this step is a no-op behaviorally.
4. **Set `TELEGRAM_ENABLED=true`** on `worker` and let it redeploy (or `railway redeploy -s
   worker`). On startup the worker logs `{"telegram":"getMe", "username": ...}` (a `getMe`
   self-check — failure only warns, never blocks startup) and registers the bot's slash commands
   (`setMyCommands`). The poll loop (`getUpdates`, long-polling up to 25 s) and the notify push
   then run on their own cadence, alongside (not blocking) the existing analysis/review/embed
   ticks — see `runTelegramLoop` in `scripts/worker.ts`.
5. **Real-device walkthrough**, from the owner's Telegram account (the one behind
   `TELEGRAM_OWNER_CHAT_ID`):
   - Send `/help` — get the usage summary.
   - Send a photo — get "已收到，分析中…", then (once analysis finishes) a decided/pending card
     with 保留/丢弃/重跑分析 buttons; press one and confirm the message updates in place.
   - Send free text — get search results (or "没找到…") pointing at `caphub.agentjoey.ai`.
   - Send `/pending` and `/stats` — get the expected replies.
   - Force a capture whose first analysis fails (e.g. an unsupported image) and confirm it still
     arrives as a `❌ 分析失败` card with a single 重跑 button, even though it never became a
     library card.
   - Restart the `worker` service mid-conversation (Railway dashboard) and confirm no message is
     silently dropped, and that at most the in-flight message may repeat after the crash
     (delivery is at-least-once by design, not exactly-once — the offset in
     `caphub_v2.telegram_state` is only persisted after a message finishes handling, so a crash
     between "handled" and "offset saved" reprocesses that one message on restart; every handler
     tolerates this — capture dedupes, decide/requestRerun are idempotent under their own
     conflict checks).
6. **Rollback**: set `TELEGRAM_ENABLED` back to `false` and let `worker` redeploy. No schema
   rollback is needed — migration 006 is additive and inert with the flag off (the bot simply
   stops polling; in-flight `getUpdates` offset state is left in place for a future re-enable).

## Mini App outside Cloudflare Access (AJ-1723)

The Telegram Mini App does not go through Cloudflare Access. An Access login inside Telegram's
WebView redirects away and back, which drops the `#tgWebAppData` fragment that carries Telegram's
signed initData, so the first open after Access expired never signed in. The Mini App's only
credential is the mini session cookie minted from that signed initData (owner id only); the app's
guard (`lib/auth/guard.ts`) checks it on these paths and never accepts it anywhere else.

Release order (the code works behind Access too, so deploy it first):

1. Merge and let `web` deploy.
2. In Cloudflare Zero Trust → Access → Applications, add a **Bypass** policy (Include: Everyone),
   either on the existing caphub application scoped to these paths or as a separate self-hosted
   application with these paths, placed so it wins over the caphub application:
   - `caphub.agentjoey.ai/mini` and `caphub.agentjoey.ai/mini/*`
   - `caphub.agentjoey.ai/api/mini/*`
   - `caphub.agentjoey.ai/_next/static/*` (public build assets and fonts the Mini App loads)
   - `caphub.agentjoey.ai/favicon.ico`
   Do **not** bypass `/api/objects/*`, `/api/mcp`, `/library`, `/review` or `/`; the Mini App uses
   its own image proxy `/api/mini/objects/*`.
3. Check, from a phone in Telegram with no Access session (or a private browser for the 401s):
   - Opening the Mini App from the bot menu signs in on the first open, with no Access code.
   - `https://caphub.agentjoey.ai/mini/library/x` in a private browser answers 401, not the Access
     login page; `https://caphub.agentjoey.ai/library` still shows the Access login page.
   - A failed sign-in shows 「Telegram 登录失败，请关闭后重新打开小程序。」 and the web log has a
     `mini_session_client_failure` line with its reason code.

Rollback: delete the Bypass policy. Access then fronts `/mini` again and the code still works
behind it (the original failure mode returns: the first open after Access expires fails).

