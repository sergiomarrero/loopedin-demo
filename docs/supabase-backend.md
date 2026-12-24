# LoopedIn — Supabase backend

The production database for LoopedIn is **Supabase Postgres**:

| | |
|---|---|
| Project | `loopedin` |
| Ref | `sygeaxmjmkwedwkvoopb` |
| Org | Rebel One (`fbeiwgzbocqpnutrsnkm`) |
| Region | us-east-1 |
| Dashboard | https://supabase.com/dashboard/project/sygeaxmjmkwedwkvoopb |

Two consumers, one database:
- **This repo's Express + Prisma server** (full-stack deploys, e.g. Render) —
  plain Prisma over the Postgres connection string.
- **`sergiomarrero/loopedin-research`** (loopedin.rbl1.com) — Next.js route
  handlers via supabase-js with the server-only secret key. That repo owns the
  researcher console going forward.

## State (July 2026)

- Schema applied via migrations `loopedin_initial_schema` +
  `org_member_identity` — the 8 LoopedIn/Vox tables (identical to the SQLite
  dev schema, generated from `server/prisma/schema.postgres.prisma` with
  `prisma migrate diff`) plus `OrgMember` (email → org + role, used by
  loopedin-research's identity layer).
- Fully seeded with the canonical seed output (`server/src/seed.ts` +
  `server/src/vox/seed-vox.ts`): 75 members, 6 orgs, 19 questions, 75 answers,
  32 themes, 11 synthesis runs, 7 urgent signals, 69 enrichments — verified
  row-for-row against a fresh local seed. (Enrichment `embedding` is seeded
  `'[]'`: synthesis recomputes embeddings from answer text and never reads the
  stored column.)
- **RLS is enabled on every table with no policies.** Idempotent to re-push
  and re-seed (seeding uses `ON CONFLICT DO NOTHING` / upserts).

## Two Prisma schemas (keep in sync)

| Schema | Provider | Used for |
|---|---|---|
| `server/prisma/schema.prisma` | sqlite | local dev — `npm run setup` / `npm run dev` keep working offline with zero config |
| `server/prisma/schema.postgres.prisma` | postgresql | production / Supabase |

Same models in both — **if you touch one, mirror the change in the other.**
(Single-schema would force every local dev setup to carry a Postgres URL;
this keeps the zero-config dev loop.) The `OrgMember` table exists only in
Supabase for now (created by loopedin-research's migration); add it to both
schemas here if the Express server ever needs it.

## Point the server at Supabase

```bash
# server/.env — get the exact string from Dashboard → Connect.
# Local dev on a network with IPv6: the direct host works.
DATABASE_URL="postgresql://postgres:[PASSWORD]@db.sygeaxmjmkwedwkvoopb.supabase.co:5432/postgres"
# Render (IPv4-only egress) and most laptops: use the SESSION pooler instead —
# see "Connection pooling" below for the exact form.

cd server
npm run generate:pg   # regenerate the Prisma client from the postgres schema
npm run db:push:pg    # sync schema (no-op when already in sync)
npm run seed          # idempotent
npm run dev           # or: start
```

Render: `render.yaml` is already wired — it builds with
`npm run deploy:build:supabase` and prompts for `DATABASE_URL` on first apply.

## Security posture

- The intended access paths are server-side only: Prisma over the direct
  Postgres connection (`postgres` role owns the tables and bypasses RLS), and
  loopedin-research's supabase-js client with the secret key.
- RLS enabled + zero policies ⇒ Supabase's Data API (PostgREST with the
  anon/publishable key) can read and write **nothing**. This is load-bearing
  for the anonymity invariant: `Member.email/phone` must never be reachable
  from a browser key.
- Keep it that way: do not add RLS policies or browser-side supabase-js
  clients without revisiting the anonymity rules in `CLAUDE.md`.
- Connection string and secret key are server-only secrets. Never
  `NEXT_PUBLIC_`/`VITE_` them.

## weloopedin.com stays disconnected (deliberate)

The Vercel deploy of `weloopedin.com` (landing + `/member`) is **frontend-only
demo mode**: its `/api` calls 404 and every call site falls back to seed data +
localStorage. Do **not** connect it to this database — that deploy is the
public demo, and keeping it stateless is intentional. The researcher console
retired from here (`/researcher` now redirects to loopedin.rbl1.com).

## Housekeeping

- A second, older Supabase project named **"LoopedIn"** (ref
  `kisvijmgaciomuqhntds`, us-west-2) exists in the org but is **INACTIVE**
  (paused, predates this work). It is unused by this repo — delete it from the
  dashboard if it's not wanted, or restore it and migrate if it holds anything
  valuable.
- New-project cost note: the `loopedin` project bills at the org's standard
  $10/month project rate.

## Scale & data handling

Target: **thousands of members**, SMS-first, one Render web service + Supabase
Postgres. What the server now does for that, and what it honestly does not.

### Connection pooling (read this before pasting `DATABASE_URL` into Render)

| Where | Use | Why |
|---|---|---|
| **Render runtime** | Supavisor **session** pooler: `postgresql://postgres.sygeaxmjmkwedwkvoopb:[PASSWORD]@aws-0-us-east-1.pooler.supabase.com:5432/postgres` | Render egress is IPv4; the direct host `db.<ref>.supabase.co` is **IPv6-only** and will not connect. Session mode keeps Prisma's prepared statements working. |
| If session slots run out | Transaction pooler, port **6543**, with `?pgbouncer=true&connection_limit=1` appended | Transaction mode multiplexes many app connections onto few DB slots; Prisma needs the `pgbouncer=true` flag to stop using prepared statements. |
| `prisma db push` at build | Same URL as runtime | Render's build (`deploy:build:supabase`) already runs `prisma db push --schema prisma/schema.postgres.prisma` once per deploy, then the idempotent seed. We deliberately do **not** add `directUrl` to the schema — it would demand a second env var at push time for no gain. |

Supabase Micro allows ~60 direct connections; Prisma's default pool is
`num_cpus * 2 + 1` per instance. One Render instance on the session pooler is
comfortably inside that. Before running more than ~3 instances, move to the
transaction pooler.

### Indexes

Both Prisma schemas carry the same indexes (added for this scale pass):
`Answer(memberId)`, `Answer(questionId, createdAt)`, `Question(status, feed)`,
`Question(orgId, createdAt)`, `MessageLog(createdAt)`,
`MessageLog(direction, templateKey, createdAt)`, `ConversationState(flow,
optedOut)`, on top of the existing `MessageLog(memberId, createdAt)` and the
unique keys. They cover the feed query, the engine's eligibility walk, the
scheduler's paged member scan, the daily-cap `groupBy`, and retention sweeps.
`prisma db push` creates them on Supabase at the next deploy (`CREATE INDEX`
is online in Postgres; the tables are small enough that it is instant).

### Request hardening (server)

- `trust proxy = 1` so `req.ip` / `req.protocol` are the client's behind
  Render's TLS terminator (rate limits and Twilio signature URLs depend on it).
- Body caps: JSON and form bodies **64 kb** (413 beyond); answer text **2,000
  chars**; profile / qualifiedFor JSON **8 kb**; inbound SMS body truncated at
  **1,600 chars** (Twilio's own ceiling).
- Rate limits (in-memory token buckets, per phone and per IP):
  `/member/otp/request` 3 per 10 min per phone and 20 per hour per IP;
  `/member/otp/verify` 10 per 10 min per phone (on top of the 5-try code
  lockout). 429 with `Retry-After`.
- Phone normalization is one shared function (`server/src/lib/phone.ts`)
  applied at register, OTP, and on Twilio `From`, so an app member who later
  texts us is the **same** `Member` row (phone is the join key); the engine
  links the number on first contact instead of re-running signup.
  Un-normalizable phones get 400; a phone already linked to another member
  gets 409 with a clear message.
- Webhook idempotency: Twilio retries on timeout. The inbound `MessageLog`
  row is written **before** the engine runs, and `MessageLog.twilioSid` is
  unique — a duplicate `MessageSid` short-circuits with no engine run, so a
  retry can never double-record an answer. Status callbacks were already
  idempotent (`updateMany`).
- CORS: production allows only `CORS_ORIGINS` (comma-separated) or, by
  default, `PUBLIC_APP_URL`. Same-origin requests carry no `Origin` and pass.
  Dev is open.
- `/api/health` does a timeout-guarded `SELECT 1` and answers
  `{ok:true, db:true}` (200) or `{ok:true, db:false}` (503) so Render's health
  check recycles a wedged instance. SIGTERM stops accepting connections,
  drains in-flight requests, `prisma.$disconnect()`s, then exits (10 s hard
  stop).

### Scheduler (fan-out and profile drip)

Reachable members are walked in **pages of 500** (keyset on id). Per page:
one `groupBy` for today's push counts, one `findMany` for the members, then
sends run **5 at a time with 100 ms pacing** (`MESSAGING_SEND_CONCURRENCY`,
`MESSAGING_SEND_DELAY_MS`). Daily-cap semantics are unchanged (max
`MESSAGING_DAILY_CAP` unsolicited pushes per member per day; one push per
member per run, verified with 1,100 synthetic members). Fan-out and drip run
through one in-process queue, so an admin approval landing mid-drip waits its
turn instead of racing the cap check; the hourly tick is skipped while any run
is in flight. The queue is per instance — see "What breaks first".

### PII inventory

| Data | Where | Who can read it |
|---|---|---|
| Phone number (E.164) | `Member.phone`, `ConversationState.phone`, implicitly `MessageLog` (via `memberId`) | Server only. Never on any org/Vox route. |
| Email (real for app signups; placeholder `sms-<digits>@members.weloopedin.com` for SMS signups) | `Member.email` | Server only. |
| Profile JSON: alias, ZIP, birth year, income bracket, family, education, languages, benefits, race/ethnicity | `Member.profile` | Server only. Orgs see **city-level** and attribute chips in aggregate; race/ethnicity is aggregate-only, never a filter. |
| Message bodies (what members texted and what we sent) | `MessageLog.body` | Server only. Doubles as the TCPA/CTIA consent record (JOIN, STOP, the opt-out line). |
| Answer text | `Answer.text` | Orgs see it **anonymized** (coded id + attrs). Vox reads it for synthesis. |
| OTP hash (10-minute lifetime) | `ConversationState.context` | Server only; single use, deleted on verify. |

The database enforces this: **RLS is on with zero policies**, so Supabase's
browser-facing Data API can read nothing. The only readers are the Express
server (Prisma, `postgres` role) and loopedin-research's server-side client.

### Retention (recommended — not yet automated)

- `MessageLog`: keep **24 months** (TCPA consent/opt-out evidence; statute of
  limitations is 4 years, 24 months is the common operational compromise —
  confirm with counsel). Monthly sweep:
  `DELETE FROM "MessageLog" WHERE "createdAt" < now() - interval '24 months';`
- Opted-out numbers: keep the row that proves STOP, drop the rest of their
  content after 30 days:
  ```sql
  DELETE FROM "MessageLog" m USING "ConversationState" s
  WHERE s.phone IS NOT NULL AND m."memberId" = s."memberId" AND s."optedOut"
    AND m."createdAt" < now() - interval '30 days'
    -- mirror engine.ts keyword handling: "Stop." / "STOP!" are opt-outs too
    AND NOT (m.direction = 'inbound' AND upper(regexp_replace(m.body, '[.!\s]', '', 'g')) IN ('STOP','STOPALL','UNSUBSCRIBE','CANCEL','END','QUIT'))
    AND m."templateKey" IS DISTINCT FROM 'stop_confirm';
  ```
  `ConversationState.optedOut = true` itself is permanent — never delete it,
  or the number could be re-messaged.
- Run these as a Supabase scheduled function (pg_cron) or a Render cron job;
  neither is wired yet.

### Export / delete on request

A member proves the number via the app's code login, then staff run:

```sql
-- Export (one phone)
SELECT m.*, (SELECT json_agg(a) FROM "Answer" a WHERE a."memberId" = m.id) AS answers,
       (SELECT json_agg(l) FROM "MessageLog" l WHERE l."memberId" = m.id) AS messages
FROM "Member" m WHERE m.phone = '+1XXXXXXXXXX';

-- Delete / anonymize. Answers stay (orgs paid for aggregate results) but lose
-- the link to a person; the phone is kept ONLY as an opt-out marker.
BEGIN;
UPDATE "Answer" SET text = NULL, attrs = '[]' WHERE "memberId" = (SELECT id FROM "Member" WHERE phone = '+1XXXXXXXXXX');
DELETE FROM "MessageLog" WHERE "memberId" = (SELECT id FROM "Member" WHERE phone = '+1XXXXXXXXXX');
UPDATE "ConversationState" SET "memberId" = NULL, context = '{}', flow = 'idle', "optedOut" = true WHERE phone = '+1XXXXXXXXXX';
UPDATE "Member" SET email = 'deleted-' || id || '@members.weloopedin.com', phone = NULL, profile = '{}', "qualifiedFor" = '{}' WHERE phone = '+1XXXXXXXXXX';
COMMIT;
```

(`Answer.memberId` is a required FK, hence anonymize rather than delete.)

### Backups

Supabase Pro includes **daily backups (7-day retention)**. Add the
**Point-in-Time Recovery** add-on before launch so a bad migration or a
mistaken delete can be rolled back to the minute. Verify a restore once
against a scratch project.

### Capacity statement (honest)

Render **Starter** (0.5 CPU / 512 MB) + Supabase **Micro**:

- **Inbound SMS**: the webhook acknowledges Twilio immediately and processes
  async; each message costs ~5–8 small queries. Comfortably **5,000–10,000
  inbound messages per hour** on one instance (~2–3/s sustained); Twilio's
  per-number inbound rate, not this server, is the first ceiling.
- **Member app API**: feed + answer + profile calls are index-backed single-row
  work; **~50 req/s** sustained on Starter before CPU becomes the limit.
- **Fan-out**: 5 concurrent × 100 ms ⇒ ~**40 sends/s theoretical**, in
  practice bounded by Twilio toll-free throughput (≈3/s per number, so a
  10,000-member fan-out takes ~1 hour per toll-free number; add numbers or a
  short code for faster blasts). The run is paged, so memory is flat.
- **Database**: at 10,000 members × ~50 messages/year ≈ 500k `MessageLog`
  rows — trivial for Postgres; Micro's 8 GB is years of headroom.

**What breaks first at scale**, in order:
1. **Running more than one Render instance.** The OTP rate limits are
   in-memory *per instance* (N instances ⇒ N× the limit), and the scheduler's
   run queue is per instance, so two instances would both run the hourly
   drip (and fan-outs) and race the daily cap. Before scaling out: move rate limits to a
   Postgres table (or Redis) and lock the drip with `pg_advisory_lock`.
2. **The scheduler loop itself.** It still does one eligibility walk + one
   `preferredChannel` lookup + one state update per *eligible* member. Fine
   to ~50k members per hourly tick; beyond that, move fan-out to a queue
   (pg-boss on this same Postgres is the no-new-infra option).
3. **Supabase connection slots** if the Render plan is upgraded to many CPUs
   (Prisma pool grows with CPU count) — switch to the transaction pooler.
