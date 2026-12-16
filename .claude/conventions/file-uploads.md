# File uploads

**File bytes never pass through a route handler.** A Vercel function caps its
request body at 4.5 MB and returns `413 FUNCTION_PAYLOAD_TOO_LARGE` above that,
rejected at the platform edge before any handler code runs. The limit is not
configurable. Regulatory PDFs exceed it routinely, so every client upload goes
straight to Blob storage instead.

## The pattern

Three pieces, all of which already exist for PDFs — copy them for any new
upload surface rather than accepting a form body:

1. **Browser** — `upload()` from `@vercel/blob/client` with `multipart: true`
   (Blob handles up to 5 TB, uploading parts in parallel and retrying failures),
   `handleUploadUrl` pointing at a token route, and `onUploadProgress` for a
   progress bar. Pass the original file name in `clientPayload`.
2. **Token route** — `handleUpload()` from `@vercel/blob/client`, auth-gated
   with `getToken`. This is where an upload is authorised, so it is where an
   upload is *refused*: check duplicates and set `allowedContentTypes` /
   `maximumSizeInBytes` in `onBeforeGenerateToken`, so a rejected file never
   transfers a byte. The returned client token carries those constraints — they
   are enforced by Blob, not by the browser.
3. **Ingest route** — receives a small JSON manifest of finished uploads
   (`UploadedFile[]` from [lib/upload.ts](../../lib/upload.ts)) and starts work.
   It re-checks anything the token route checked: that route is a convenience
   for the browser, not a guarantee, and a client can skip it.

Shared constants, the name-normalisation rule, and the manifest type live in
[lib/upload.ts](../../lib/upload.ts) so client and server cannot disagree.

## A second surface: the AER schedule workbooks

`POST /api/ingestSchedule` and `/api/ingestSchedule/token` are that pattern
copied, not the PDF routes widened. The two authorise different things, and the
difference is the point: the PDF token route refuses a duplicate document name,
which is right for the knowledge base — chunk ids are built from it — and wrong
for a quarter that may legitimately be re-uploaded to correct it. So
`ALLOWED_UPLOAD_CONTENT_TYPES` and `ALLOWED_SPREADSHEET_CONTENT_TYPES` are
separate lists and each caller names the one it means. Widening the PDF list
instead would let a workbook through the token route and then fail it deep
inside `createMarkdown`, with an error about Markdown rather than about the
file being a spreadsheet.

## A third way in: `submit_schedule`, and the one credential on `/mcp`

`submit_schedule` is an MCP tool that takes an AER workbook URL, a schedule number and a period label. It is the only tool on the public `/mcp` endpoint that will fetch a supplied URL from inside the deployment and start a run, which is exactly what `request_document` refuses to do — that tool stores a URL as a suggestion precisely so an unauthenticated caller cannot use this server as a proxy into its own network.

What makes the difference is `MCP_INGEST_SECRET` ([lib/ingestSecret.ts](../../lib/ingestSecret.ts)), and it has three outcomes rather than two:

| Secret | What happens |
| --- | --- |
| none offered | a pending row in `schedule_requests`. Nothing fetched. The `request_document` contract. |
| offered and accepted | `downloadToBlob` + `start(ingestSchedule, …)`, same as an operator using the page. |
| offered and refused | nothing ingested **and nothing queued** |

That third row is the one worth keeping. A wrong secret quietly becoming a queued request would have the caller report the quarter as loaded, with a row in a review queue as the only evidence against it — so a rejected credential says so and writes nothing.

**It is not `APP_PASSWORD`.** An MCP tool argument travels through model context, client transcripts and whatever host relays the call; a credential that also grants the whole signed-in UI does not belong in that path. A scoped secret limits what a leak costs to "someone can queue an AER workbook" and can be rotated without locking anyone out.

**Unset means refuse.** With no secret configured, every value is rejected and only the queue path works. That is the opposite of how `anthropicByok` degrades a few files away, deliberately: a missing *billing* credential is not a reason to stop ingesting a document, and a missing *authorisation* credential is not a reason to start one. `pnpm verify:ingest-secret` pins it.

The queue is resolved by `POST /api/scheduleRequests`, which is where a queued URL is finally fetched — the same shape as `documentRequests`, and the same reason: approval by a signed-in human is the event that makes a model-supplied URL safe to fetch. The operator can correct the schedule and period on approval, because those two fields are the workbook's identity and a quarter stored under the wrong label is wrong in a way no later query can detect.

## A fourth way in: `autoIngest`, bounded by publisher rather than by credential

`request_document` takes `autoIngest`, and with it the tool does what the rest
of its contract refuses: fetches the supplied URL from inside the deployment and
starts `ingestPdf`. What bounds it is not a secret but the host allowlist in
[lib/publishers.ts](../../lib/publishers.ts), and the asymmetry with
`submit_schedule` above is deliberate.

`assertPublicHost` already closes the SSRF class on every redirect hop, so what
is left at risk is public Blob as free file hosting, unauthenticated spend on a
Sonnet parse plus ~80 Haiku calls billed to us through BYOK, and — the one that
matters — **corpus poisoning**: a planted PDF becoming a cited regulatory
source, handed back by `search_docs` with a blob URL attached. A secret does not
bound that. A secret bounds *who* may ingest; only an allowlist bounds *what*
may be ingested, and anyone holding a leaked secret could still name any URL on
the internet. So the publisher set is a code-level decision reviewed in a diff
and is deliberately **not** overridable by a runtime credential.

The outcomes differ from `submit_schedule`'s third row in exactly one place: a
host that is not on the list **still queues**. Nothing was offered and refused —
a hostname is not a credential — so the ordinary `request_document` contract
applies and the response names the permitted hosts rather than erroring.

AEMO is absent from the list, and that is measured rather than cautious: the
deployment gets `403 Forbidden` from Cloudflare on every `aemo.com.au` path,
static `/-/media/files/**.pdf` included, in the same minute `aer.gov.au` answers
normally. Listing a host is a claim this app can reach it. Two further bounds
travel with the fetch: the max-bytes cap is threaded into `downloadToBlob` as a
**parameter** (`maxInlinePdfBytes(MARKDOWN_MODEL)`, ~23 MB, against the 500 MB
`MAX_UPLOAD_BYTES` default) rather than by adding a second fetcher — add a
bound, never a fetcher — and a URL already recorded in `uploads.source_url`
(see [db/uploads_source_url.sql](../../db/uploads_source_url.sql)) is reported as
already ingested instead of parsed again. `pnpm verify:publishers` pins all of it.

**Identity is the URL, not the prose title — in both directions.** Two measured
failures, opposite in effect and identical in cause, both with an exact URL in
hand. *Refusing a document the corpus does not hold:* `matchIndexedDocuments`
scores coverage over title tokens at 0.6, and this branch treated that score as
a decision — `created: false`, no row written. Asked for the *AER Reliability
Compliance Procedures and Guidelines*, four of `[aer, reliability, compliance,
procedures, guidelines]` matched a gas-pipelines decision ingested seven
minutes earlier and one did not: `reliability`, the only token that identifies
it. The AER names a whole family of instruments from one template, so adding a
document to this corpus made its siblings harder to add. The same URL ingested
in 3m33s under a longer title. *And admitting one the queue already had:* the
pending guard is the unique index `document_requests_pending_title_idx`, on
`LOWER(TRIM(title))`, so one leading `AER ` made two rows for one
`source_url` — the unattended path fetched a document a person had queued three
months earlier and left their row sitting `pending`, with no link between the
two.

So `indexedDocumentDecision` asks the exact question first — a URL in
`uploads.source_url` names *this file* — and only then the fuzzy one, which is
the ordering bug underneath the first measurement. The bar for *refusing* on a
title is now every token of the request accounted for, not 60% of them;
anything less rides along as `possibleDuplicates` on whatever response the call
ends with, because **a refusal leaves nothing behind, so the gap it creates is
invisible** — no row, nothing in the review queue, no record that a document
was wanted and turned away. The old refusal's advice made it worse: "call again
with a title that distinguishes it" works only because extra tokens raise the
denominator, so it rewarded padding a title while the tool's description
demands the full official title and nothing else. It now says to supply the URL
instead. `matchPendingRequest` closes the other direction by matching a pending
row on its normalised URL as well as its title, title first because that is
what the index is on; a row found by URL carries the same document by
construction, so `pendingDuplicateAction` *resolves* it and the human's row is
attached to the run. The residual limit is version tokens, which `titleTokens`
strips: a version 6 asked for without its number still reads as the indexed
version 5, and the URL is what settles that. `pnpm verify:publishers` pins the
precedence, because the exact check answering second is the whole of the first
bug.

**It may not resolve a request a human is still holding.** The first version
did. On a pending row with the same title it set `status = 'approved'`,
`resolved_at = NOW()`, cleared `status_detail` and **rewrote `source_url` to the
caller's URL** — so a model could approve someone's review item and silently
change which document it was for, with nothing left recording where it had
pointed. The URL separates the three cases, and `pendingDuplicateAction` in
[lib/documentRequests.ts](../../lib/documentRequests.ts) is where they live: the
same URL *resolves* the row (the human asked for this exact document and it is
now being ingested), a row holding no URL is *filled* (null held no information,
so provenance is added rather than replaced), and a **different** URL is
*refused* — two documents are in play under one title and the queue is where a
human settles that. The decision is pure and separate from the tool precisely so
an offline check can reach it; the `UPDATE` is written `COALESCE(source_url, …)`
as well, so a later change to that decision still cannot destroy what a person
recorded.

**And it claims the document before it starts anything**, with
`beginIngestionRun`, exactly as `POST /api/upload` does. The public path had no
concurrency guard at all: `ingestion_runs`' primary key is what stops two
callers naming one document from running two `ingestPdf` workflows over the same
chunk ids, and the claim row is also the only durable handle on a run that dies
*during* the parse — `recordResumePoint` writes a row from inside the workflow,
which is too late for a parse that never banked. A caller that loses the race is
told so and the blob it just downloaded is deleted, since every download gets
its own uuid-prefixed pathname and so cannot touch the live run's copy.

**A refusal's reason is in a field, not only in the prose.** Three branches end
in `status: "pending"` — no URL supplied, host not on the allowlist, and the
file name already taken by a different document — and each calls for a different
response: supply a link, stop retrying this host, let a human settle a
collision. All three said so only in `content[0].text`, and at least one client
surfaces `structuredContent` alone, so they arrived indistinguishable, with no
reason at all, while the fetch-failed branch a few lines up had carried one all
along. The name clash is the one that matters, because it is the only pending
state a caller should not try to resolve by itself; it now names the document it
collided with, which is something the caller can act on.

**The failure row is behind the queue cap, which it was not.** The
`MAX_PENDING_REQUESTS` check sits after the auto-ingest block, so the `INSERT`
recording a failed fetch bypassed it: a caller naming a host that answers 403
could grow the pending queue without bound, one distinct title at a time, each
row looking like an ordinary unreviewed request. Only the `INSERT` is gated — an
`UPDATE` of a row that already exists adds none — and when the queue is full the
tool says the failure was *not* recorded rather than implying a review will
happen.

**And a claim left by a dead run is not a run in flight.** The claim above
closed the concurrency hole and opened a smaller one, found by trying to
recover a real run. Nothing deletes an `ingestion_runs` row when a run fails —
`clearIngestionRun` is called only from a successful `recordUpload` — so the
row a dead run leaves behind is, to `isConcurrentIngestion`, indistinguishable
from a live claim, and it never expires. `wrun_01M9WP56Q87RGM57W7B362C83A`
failed at `extractGraph` in an Aura outage after banking its Markdown, and
`request_document` then reported that document as *already being ingested*
while `ingestion_status`, reading the same row, reported the run failed at
"Extracting graph" and resumable. Two tools, one row, opposite answers, and the
one a model is told to trust was the wrong one. Note the direction, which is
the dangerous one: not a visible gap but a confident claim that the document is
on its way.

The row names its run and the runtime knows what became of it, so
`claimState` in [lib/ingestSteps.ts](../../lib/ingestSteps.ts) asks rather than
assumes, and the refusal says which of the four it is. `unknown` is a state of
its own because a run the runtime has aged out could be either — a long-ago
success or something that died five minutes ago — and "I cannot tell" is the
only answer that is right both ways.

**It does not take the claim over on a timer**, which is the obvious next move
and is wrong twice. A stale row's `markdown_url` is the banked parse, the one
thing that makes the run finishable without re-paying for Sonnet, and a
takeover overwrites exactly that — the rows eligible for takeover are the ones
worth keeping. And the bound would have to exceed the longest a healthy run can
sit between writes, which is the `createMarkdown` gap: the same parse that has
no `abortSignal`, no `maxRetries` override and no elapsed-time log, so there is
no distribution to size a bound against. This repository already paid for that
lesson on `INFERENCE_TIMEOUT_MS` — size a cap from a measurement, not from
feel, and an instrument that averages over retries cannot measure what you are
retrying. Bound the parse first; a takeover after that is an arithmetic
question rather than a guess.

So the document stays claimed until an operator finishes or discards the run on
the upload page. That is a real limit and the tool now states it, which is the
whole of the fix: a caller that is told a run stopped can say so, while one
told the document is on its way cannot.

## Fetching by URL is the same fetcher

A document the server fetches itself — an approved `request_document`, or an
AER workbook linked from a release page — goes through `downloadToBlob` in
[lib/fetchDocument.ts](../../lib/fetchDocument.ts), parameterised by a
`DocumentKind` rather than copied. That file resolves the hostname and checks
the *resolved* addresses on every redirect hop, because a server-side fetch of
a supplied URL leaves from inside the deployment, where it can reach metadata
endpoints and anything else not exposed to the internet. A second fetcher would
lose all of that while looking like it worked. Add a kind; never a fetcher.

## Why a fetch failed is written once, so it has to be the reason

`describeFetchFailure` in [lib/fetchDocument.ts](../../lib/fetchDocument.ts) is
what every caller stores in `status_detail`: `POST /api/documentRequests`,
`POST /api/scheduleRequests` and `request_document`'s unattended path. One
helper rather than a ternary at each site, for two reasons that were both
found the expensive way.

**A refusal is often wrapped rather than thrown.** `cappedStream` errors the
stream with a `DocumentFetchError` and `put` then rejects with an error of its
own carrying it as `cause`, so `error instanceof DocumentFetchError` is false
for the single most informative failure on this path — a document over the
size cap. The review queue holds a row from 2026-09-16 reading `Could not
fetch the document`, and three months on there is no way to tell whether that
was a 403, a hop timeout or the cap, because the generic sentence fits all
three. The cause chain is walked now, and shape is accepted alongside identity
for the reason `asNotionError` accepts it.

**And the reader is not necessarily signed in.** `ingestion_status` serves
`status_detail` over the public `/mcp` endpoint, which is a weaker premise than
the one [`describeSyncError`](../../lib/syncErrors.ts) reasons from — that the
only reader is an operator who can already see the logs. So quoted text is
redacted *and* length-clamped here, and an unexpected failure is described by
stage, name and code rather than quoted at length. What is quoted is worth the
exposure: every throw site in that file names a status code, a host, a hop
timeout or a byte cap, and those are exactly the facts that tell a caller to
stop retrying.

`resolved_at` is set on a failed row as well as an approved one. Without it the
row renders as "not yet resolved" — open, waiting, when nothing is going to
pick it up — and the failure has no timestamp at all. `resolveScheduleRequest`
had always done this for the sibling table; `document_requests` was the one
that drifted.

## Do not use `onUploadCompleted`

It is a Blob-to-server callback that cannot reach `localhost`, so depending on
it to kick off work means local development needs a tunnel. The browser POSTs
the manifest to the ingest route once its uploads finish instead.

## Server-side `put()` is still fine

The rule is about bytes arriving *from a client*. Content the server generates
itself — `uploadMarkdown` writing converted Markdown — writes to Blob directly
with `put()` and is unaffected by the request-body limit.

## Consequences for the workflow

Because the PDF is already stored before ingestion starts, `ingestPdf` takes a
`BlobInfo` rather than a `Uint8Array` and there is no upload step: the pipeline
begins at `createMarkdown`. This also keeps the document out of the workflow
journal, which would otherwise persist every uploaded PDF a second time.
