<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://ai.google.dev/static/site-assets/images/share-ais-513315318.png" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/40151e6f-f9ac-4878-8fd2-d541f6dad757

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Observability & logs

The server emits structured JSON events (one per line on stdout) for every
session lifecycle step, API call, and error — see `logEvent(...)` calls in
`server.ts`. This is how usage gets reviewed and debugged after the fact,
locally or in production.

**Locally:** the JSON lines just print in your terminal alongside the
human-readable logs. To capture them to a file for later review or to share:

```bash
npm run dev 2>&1 | tee server.log
# or, to keep only the structured JSON lines:
npm run dev 2>&1 | grep -E '^\{' > events.jsonl
```

**On Cloud Run:** stdout lines that parse as JSON are automatically captured
as structured, filterable entries in Google Cloud Logging — no extra
infrastructure or cost. To pull recent events for a review session:

```bash
# All structured events from the last 24h
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="YOUR_SERVICE_NAME" AND jsonPayload.event!=""' \
  --freshness=1d --format=json > events.json

# Just the events that indicate something went wrong or degraded
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="YOUR_SERVICE_NAME" AND jsonPayload.event=("model_fallback" OR "stt_error" OR "translation_error" OR "processing_error" OR "auth_rejected" OR "rate_limited")' \
  --freshness=7d --format=json > errors.json
```

Event types you can filter on: `channel_created`, `transmission_started`,
`transmission_stopped` (has a `reason`: `stopped` / `max-duration` / `idle` /
`broadcaster-disconnected`), `listener_joined`, `language_switched`,
`listener_left`, `chunk_processed` (has `latencyMs`, `chunkBytes`,
`targetLanguages`, and the full `original`/`translations` text),
`chunk_empty`, `chunk_too_large`, `rate_limited`, `auth_rejected`,
`model_fallback`, `stt_error`, `translation_error`, `processing_error`.

**Handling exported logs:** `chunk_processed` includes the actual spoken
transcript and translations by design (see the comment above `logEvent`'s
definition in `server.ts`). Cloud Logging's default retention (30 days) is
the intended source of truth — treat any file you export as temporary and
delete it once you're done reviewing, rather than keeping standing copies.
Both the Broadcaster and Listener views disclose that sessions are logged;
if you change what's logged, update those notices to match.
