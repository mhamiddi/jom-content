# Jom Content Topic Bank

## Purpose

Persist every curated daily Threads topic suggestion and let Hamiddi review the suggestion outcome after publication.

## Canonical flow

1. The 7:30AM Threads suggestion cron reads the existing voice/content banks and 14-day performance data.
2. It produces 3-5 curated topic records.
3. `save-daily-topic-suggestions.py` writes every record to the local append-only archive at `~/.hermes/content_bank/daily_suggestions.jsonl` and syncs the batch to `POST /api/topics`.
4. Cloudflare Pages KV key `topic_bank` is the dashboard source of truth for interactive feedback.
5. `topics.html` renders the bank, grouped by suggestion date, with filters, thumbs up/down feedback, feedback notes, and published-state tracking.

## Topic record

```json
{
  "id": "stable-run-id-rank-hash",
  "runId": "cron-run-or-date",
  "suggestedDate": "YYYY-MM-DD",
  "suggestedAt": "ISO-8601",
  "rank": 1,
  "topic": "Short topic title",
  "angle": "The proposed angle",
  "pillar": "Hermes Agentic AI",
  "why": "Why this fits, grounded in the source data",
  "source": "@handle or own performance data",
  "sourceUrl": "https://...",
  "pattern": "Reality Check",
  "hook": "Optional spoken hook",
  "feedback": null,
  "feedbackNote": "",
  "published": false,
  "publishedAt": null,
  "publishedUrl": "",
  "contentNote": "",
  "createdAt": "ISO-8601",
  "updatedAt": "ISO-8601"
}
```

## Interaction contract

- `👍` sets `feedback=up`.
- `👎` sets `feedback=down` and keeps a note explaining what failed or should change.
- Feedback is reversible. Clicking the active thumb clears it.
- `Tanda published` sets `published=true`, records the current time, and optionally stores the final post URL.
- `Undo published` clears the published state without deleting the topic or its feedback history.
- Topic records are never deleted from the dashboard; they remain part of the learning archive.

## API

- `GET /api/topics` supports `date`, `feedback`, `published`, `pillar`, and `q` filters.
- `POST /api/topics` accepts `{runId, suggestedDate, topics:[...]}` and idempotently upserts by `id`.
- `PUT /api/topics?id=<id>` updates feedback, notes, and publication state.
- Storage is isolated from the existing `posts` key in the same `JOM_CONTENT` KV namespace.

## Threads connected accounts

The dashboard publishes through the official Threads API without browser automation or a third-party scheduler.

- `GET /api/threads-accounts` returns masked account metadata only.
- `PUT /api/threads-accounts` validates a user token against `/me` and upserts the account by Threads user ID.
- `PUT /api/threads-accounts?action=default` changes the default publishing account.
- `DELETE /api/threads-accounts?accountId=<id>` disconnects an account and removes its stored token.
- Tokens are stored only in the protected `JOM_CONTENT` KV namespace under `threads_accounts`; the legacy `threads_auth` key is read as a one-account migration fallback.
- `POST /api/threads-publish?id=<postId>&accountId=<id>` publishes to the selected account and records per-account `publishedAccounts` plus an account-scoped idempotency key.

The UI exposes `Connected accounts` in the sidebar and a per-post account selector. A token is never returned by an API response or written to browser storage.

## Analytics content-bank health

`analytics.html` now includes a read-only `Health of Content Bank` section sourced from `analytics-data.json`. The daily dashboard refresh pipeline:

1. rebuilds the dedicated own Threads bank from the latest analytics DB and raw scrape snapshots;
2. runs the structural, freshness/provenance, and workflow verifier reports;
3. regenerates the dashboard snapshot with scrape age, analytics collection state, own-bank freshness, voice-bank calibration age, and verifier status;
4. exposes tone, spacing, writing and structure readiness without mutating source content.

The source workflow remains the existing daily Threads scraper and `social-analytics.db`; the dashboard is a health/readiness view, not a replacement for the content bank or calendar.

## Compatibility

The existing TikTok/Threads post calendar remains unchanged. A new `Topic Bank` link opens `topics.html`. Deployment is intentionally separate from this local implementation and requires the normal preview/user-approval gate.

## Lightweight maturity layer

The dashboard remains a static Cloudflare Pages app; it does not adopt Postiz's
React, PostgreSQL, Redis, or Temporal stack. The mature parts are kept as small
shared contracts:

- `functions/_lib/post-state.js` owns the allowed post lifecycle and bounded
  `statusHistory` records.
- `functions/_lib/publications.js` owns canonical per-platform publication
  records while legacy provider-specific fields remain for compatibility.
- `functions/_lib/provider-registry.js` is the public capability registry for
  Threads, Meta, and Repliz without exposing credentials.
- TikTok and YouTube go through Repliz (`functions/_lib/repliz.js`,
  `/api/social-publish`) since 18 Dec 2026: one Repliz schedule per chosen
  account, post now or a future time, TikTok inbox drafts, status sync and
  cancel of pending schedules. Threads stays on the official Threads API and
  Facebook/Instagram on Meta. `functions/_lib/zernio.js` is kept unused as the
  backup route.
- `functions/api/health.js` is a safe public readiness check for deployment
  smoke tests; it reports binding presence, not secret values.
- Publishing routes keep their provider-specific implementations, but update
  the shared post lifecycle and canonical publication list.

The current KV data layout remains the storage boundary. A D1 migration is not
part of this layer; it should only be considered if post volume, concurrent
editing, or query requirements exceed the single-array KV model.
