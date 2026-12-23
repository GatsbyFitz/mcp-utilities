# MCP server

[app/mcp/route.ts](../../app/mcp/route.ts) exports one `mcp-handler` handler as GET/POST/DELETE, re-wrapping the response to strip Content-Security-Policy headers (they break MCP App iframes). Tools register through the single entry point `registerAllTools` in [app/mcp/tools/index.ts](../../app/mcp/tools/index.ts) — add new tools there.

Tool schemas import `zod/v4` (`import * as z from "zod/v4"`), while the MCP Apps helpers use plain `zod`. Match whichever the neighbouring file uses.

Both search tools return a text rendering *and* `structuredContent`, and both catch errors into `{ isError: true }` rather than throwing. The text rendering is what the model actually cites, so it carries numbered citation headers built by [lib/citations.ts](../../lib/citations.ts) plus a deduplicated source list with blob URLs. `search_docs` is for direct lookups; `search_graph` is for relational questions — the descriptions say so explicitly and steer each other.

`ingestion_status` is the one tool that reports on this app rather than on the corpus, and it exists because "did the document I asked for arrive?" had no answer from outside the deployment. Two approved `request_document` rows produced nothing and said nothing: the approval route caught its `DocumentFetchError`, wrote the message to `status_detail` and logged nothing at all, so "the route was never hit", "the fetch failed" and "it is still running" were indistinguishable. It reads three sources because each knows something the others cannot — `document_requests` for what was asked and `status_detail` for why it failed (note that this tool is what makes that column publicly readable, which is why [`describeFetchFailure`](../../lib/fetchDocument.ts) redacts and clamps what it stores there rather than quoting an error freely), the workflow runtime through `readRunProgress` in [lib/runProgress.ts](../../lib/runProgress.ts) for which step is running or failed, and `uploads` plus the vector index for whether anything is actually searchable. It reports `uploads.source_url` per document where the column exists, degrading to the four columns that predate it — that field had been declared on the row type and never selected, so provenance read as absent whether or not the migration had been run.

**"The workflow completed" is not the success signal**, which is the whole reason the tool is not a one-line status read. `recordUpload` is the last step, so a completed run does mean a row exists — but the run id ages out of the runtime, and a document can finish its workflow having contributed nothing a search returns. `ingestionVerdict` in [lib/ingestSteps.ts](../../lib/ingestSteps.ts) therefore reads the stores: a row in `uploads`, `chunks > 0`, and figures **conditionally** — `guide-to-cdr-apis.pdf` has 59 chunks and no figures and is entirely correct, because its Markdown marked no page with `[Figure:`. That third clause cannot always be decided: `markedPages` comes only from a completed run's return value, so a document whose run is forgotten reports `unverified` rather than guessing between "no diagrams" and "the figure pipeline silently did nothing" — a real failure mode, since a parse that omits the markers yields zero figures and no error. `readRunProgress` moved into `lib/` for this: the upload page's poll and this tool must not drift on `resolveData: "none"` or on reading `returnValue` only once a run has completed.

**And the document is judged by its own run.** The third clause needs `markedPages`, which only a run reports, and the tool took *one* of them — the first run in the result set carrying a figure report — and applied it to every document in the response. Its own comment stated the premise it rested on, "one run per query in practice", which is false the moment a query matches a family of guidelines. Measured, same database, minutes apart, nothing ingested in between, only the query text different:

```
query "Ring-fencing guideline (electricity transmission) - version 5 - Feb 2025_1.pdf"
  both runs match; the distribution run's report wins (markedPages 0)
  -> transmission v5: complete, "the Markdown marked no figures"
query "electricity transmission) - version 5 - Feb 2025_1"
  only the transmission run matches (markedPages 1)
  -> transmission v5: incomplete, "the Markdown marked 1 page(s)"
```

One row, both verdicts, contradictory reasons — and the reason quoted was the *other* document's. Earlier verdict bugs erred in one direction each, which at least let a reader discount them; this one erred in both and non-deterministically, which removes that property entirely.

The join needs no new column: `ingestPdf` and `resumeIngest` both **return** their `fileName`, so the name and the figure report come out of one object and `markedPagesFor` in [lib/ingestSteps.ts](../../lib/ingestSteps.ts) pairs them by construction. (`document_requests` has no file-name column and `recordUpload` deletes the `ingestion_runs` row, so neither of those is available for a completed run — the obvious join is the one that does not exist.) `readRunProgress` forwards the name for that reason, including for a run with no reports at all, since the name alone is what lets a figureless document be attributed. Where no run names a document the answer is null, which is `unverified`: the answer that was always given for a run the runtime has aged out.

**A run id or a request id now finds the document too.** They did not: both returned the run, nine steps of nine completed, and `documents: []` — which is this tool's way of saying *not searchable*. Those are the two query forms its own description tells a caller to use, and a caller following it would correctly conclude the document needs re-requesting; by then `recordUpload` has cleared the claim row, so [the concurrency guard](../conventions/file-uploads.md) does not refuse the second ingest and a Sonnet parse is paid for again. It bit hardest on exactly the documents this tool asks about, since `request_document` demands the full official title and the AER names its files nothing like its documents. Documents are therefore collected from three directions: the text match, the name a completed run reports, and `uploads.source_url` against the request's own URL through `normalizeSourceUrl` (which matches nothing while `db/uploads_source_url.sql` is unapplied — the column's documented degraded state). `ID_SHAPE` also never matched a `wrun_…` id, so a run-id query reached the runtime only if some request row happened to carry it.

**And a name that merely resembles the query is not the document, whatever the query was.** The three directions above were collected into one list and every entry got a full verdict, so word overlap could answer a question it was never evidence for. Measured, by **run id**, on a run that was on step 0 of 9:

```
query wrun_01MA0H71THJG80DNQC8WKJDY3W   (Chapter 3 - Electricity networks)
  runs      0/9, "Converting to Markdown", running, error null
  documents State of the energy market 2025 - Chapter 6 - Retail energy markets
            and energy consumers.pdf
            46 chunks, 23 figures, verdict "complete"
            because "46 chunks and 23 figures are indexed"
```

Chapter 3 had produced nothing at all. The run id resolves to its request title, the title goes to `matchIndexedDocuments`, and the sibling chapter covers four of its six tokens — the two it misses, `electricity` and `networks`, being the whole of what separates the chapters. Reproduced byte-identically 90 seconds apart. The direction is the dangerous one again: not a gap but a verdict of `complete`, on a document that does not exist yet, with another document's chunk count as its reason. `runs` said `0/9` in the same response, and an explicit verdict is the part a model weighs hardest.

Raising the threshold is not the fix and the arithmetic says so — this scored 0.67, so 0.7 would catch it and a two-token difference in a longer title would not, and a threshold tuned to tonight's corpus is tuned to a moving target. The corpus is *full* of these: `State of the energy market` ships as chapters, `participant-build-pack-5` and `-6`, two versions of the metering-installation-exemption guideline, four `retail-market-procedures-*`. Every document added makes its siblings easier to mistake for it.

So `matchStatusDocuments` in [lib/documentRequests.ts](../../lib/documentRequests.ts) splits the answer in two, with one rule for every query shape rather than a rule per shape. **Three kinds of evidence are exact** — a `uploads.source_url` that matches the request's URL, a file name a completed run reported, and a file name the query gave verbatim — and only those are the document; each carries which one settled it, so a reader can see *why* a row is the answer. Everything reached by token overlap is a near match: reported, named, and carrying no verdict and no `because` at all, under a sentence saying it is a different document and that quoting its file name exactly is how to ask about it. Overlap is kept rather than removed because `normalizeTitle` is a trim-and-lowercase, so an official title never equals a file name and overlap is the only thing that serves a title query — the bug was never that it matched, it was that it answered.

Branching on query shape was the obvious fix and it leaves half the bug: a near match stamped `complete` is just as wrong for a title query, which is the shape a caller uses most. `findInFlight` also looks a claim up by run id now, so the measured case gets the *right* answer and not merely the absence of a wrong one — Chapter 3 mid-parse surfaces as a claimed, unfinished row. `pnpm verify:publishers` pins it from the measurement, including a sibling that scores *higher* than the real match still not displacing it.

**"How long has this been running" was not answerable, and the obvious field is the wrong one.** A step that has been retried reports `attempt: 2` with `startedAt` unchanged at the moment the *first* attempt began — measured on a `createMarkdown` the runtime killed at its 800-second budget twice, where the elapsed time anyone would compute from the response was the whole step rather than the try in flight. The step journal holds one record per step, updated in place, so there is no attempt-scoped timestamp to forward and nothing in `readStepStatuses` was dropping one.

Three timestamps on that record bear on the question and which of them is populated is the world implementation's business, not this app's: `startedAt` (always a lower bound — no attempt began before the step did), `retryAfter` (when the runtime scheduled the next attempt, which for a step now on attempt 2 is when attempt 2 became due) and `updatedAt` (the last write, which on a *running* step is the write that started the attempt and on a finished one is the finish — which is why it is consulted only while the step runs). `attemptTiming` in [lib/ingestSteps.ts](../../lib/ingestSteps.ts) takes the latest of whichever apply, because every one is a lower bound and the latest is the tightest, ignores anything dated in the future (a step waiting on a retry carries one, and reading it would report negative elapsed time), and names the winner in `attemptStartedFrom` rather than leaving it to be inferred — the same reason `matchedOn` is on a document row.

**The honest field is `spansAttempts`.** Where a retried step offers nothing but its own start, the elapsed figure covers every attempt and is an **over**-estimate of the current one, so it is reported as that rather than folded into the number. The direction is what makes it worth a field: a guard that acts on "this has run too long" reads an over-estimate as grounds to act, and would stop work that had barely started. `pnpm verify:publishers` pins all four cases and the two degenerate ones — no timestamps at all reports null rather than zero, and an unparseable one is ignored rather than propagated as `NaN`, which compares false against every budget and would silently refuse everything.

**And a step past that budget is dead, which the journal never records.** The elapsed figure answered "how long", and the question underneath it was "is this still working". Measured on four parses the runtime had already killed, all reporting at once:

```
status: "running", attempt: 1, attemptElapsedMs:  864804
status: "running", attempt: 1, attemptElapsedMs:  996412
status: "running", attempt: 1, attemptElapsedMs: 1002157
status: "running", attempt: 1, attemptElapsedMs: 1071802
```

Every one is past the 800-second step budget and every one still said `running`, because a step record is written by the step and a function killed at the wall clock does not get to write that it stopped. So "still working, wait" and "this died four minutes ago" arrived as the same response — the distinction this tool exists to draw. `pastStepBudget` draws it from the one fact that needs no journal entry: nothing runs past the budget, so an attempt that has is over.

Two bounds keep it from being the guess it replaces. It is read **only off an attempt-scoped figure** — `spansAttempts` marks the case where the elapsed time covers every attempt, and a step on attempt 5 that passed 800s during attempt 1 may have started attempt 5 a second ago, so the over-estimate the paragraph above exists to flag is the first input that would have made this call a live attempt dead. And the claim is about the **attempt, not the run**: a killed step may well be retried, so the run can be perfectly alive, and saying otherwise would be the same over-reach pointing the other way. `STEP_BUDGET_MS` is written down rather than set — it is the step function's `maxDuration`, which lives in the Vercel project, the same kind of out-of-code setting as the `syd1` region, and `INFERENCE_TIMEOUT_MS` is already sized by fitting inside it.

MCP prompts (user-triggered templates, distinct from model-invoked tools) mirror the tool pattern: each file under [app/mcp/prompts/](../../app/mcp/prompts/) exports a single `registerXPrompt(server)`, wired through `registerAllPrompts` in [app/mcp/prompts/index.ts](../../app/mcp/prompts/index.ts), called alongside `registerAllTools` in `route.ts`. In a client that surfaces MCP prompts as slash commands (e.g. Claude Code), they appear as `/mcp__<server>__<prompt-name>` — subject to the same session-start caching caveat as tools above.

MCP resources follow the same shape again: each file under [app/mcp/resources/](../../app/mcp/resources/) exports a single `registerXResource(server)`, wired through `registerAllResources` in [app/mcp/resources/index.ts](../../app/mcp/resources/index.ts), called alongside the tools and prompts registration in `route.ts`.

## `subscriptions/listen` is refused, and that was the hosting bill

`McpServer` advertises `listChanged: true` as soon as anything is registered, which invites a modern-era client to open a `subscriptions/listen` stream. The SDK serves one by holding an SSE stream open with periodic keepalives and tearing it down only when the client disconnects — and on a serverless function nothing disconnects first, so the stream runs to the platform wall clock and the invocation is killed at 300 seconds.

Measured over 24 hours before the fix: **707 log records on this deployment, 100% errors, every one `Task timed out after 300 seconds` on POST /mcp**, and no other request path logging at all — about **59 function-hours a day**. Fluid bills provisioned memory on the wall-clock time an instance is alive rather than on CPU, so a handful of idle subscribers reads on the invoice exactly like heavy traffic. Ordinary calls were never involved: `initialize` 0.57s, `tools/list` 1.4s, `tools/call` 0.75s, `GET /mcp` 405.

**And the streams delivered nothing.** Registration happens once per invocation inside `createMcpHandler` and nothing here ever adds or removes a tool, prompt or resource at runtime, so there is no `listChanged` event to send. Each one was a 300-second no-op.

[app/mcp/route.ts](../../app/mcp/route.ts) closes them immediately instead, with the spec's own graceful-close result (`resultType: "complete"`) rather than an error — a client told its subscription *failed* may retry hard, while one told it *completed* is reading the documented end-of-stream signal. Measured warm: **~30 ms**, against 300,000 ms.

It has to be done in the route. The SDK has a `maxSubscriptions` option, but `mcp-handler` builds the SDK handler with a hard-coded `{ legacy: "stateless", onerror }` and forwards only `ServerOptions`. Dropping `listChanged` from the advertised capabilities does not help either: a well-formed `subscriptions/listen` is served whatever the honoured filter set resolves to — a deployed probe stayed open past 40s emitting keepalives on an empty `notifications: {}` acknowledgement.

Two things worth keeping from the diagnosis. A log that is **100% errors** does not mean the service is down — it meant every *completing* request was invisible because only the killed ones logged. And `x-vercel-id` remains the only honest region signal: the runtime log's `region=` field reports the ingress edge.

## MCP Apps (interactive UI)

`display_process` pairs a tool with an HTML resource: the resource handler server-side `fetch`es a rendered Next.js page (`/process`) and returns its HTML with a CSP allowlist. This is why [baseUrl.ts](../../baseUrl.ts) exists and why it is also set as Next's `assetPrefix` — the iframe loads assets from an absolute origin. `BASE_URL` overrides it; otherwise it derives from `VERCEL_*` env vars. Bump the version in `resourceUri` when changing the UI, since hosts cache resources by URI.

Apps register through `registerAllApps` in [app/mcp/apps/index.ts](../../app/mcp/apps/index.ts), called alongside the tools, prompts and resources in `route.ts`.

**Register an App with `server.registerTool`/`registerResource` directly, not with `registerAppTool`/`registerAppResource`.** Those helpers, from `@modelcontextprotocol/ext-apps/server`, are typed against the older `@modelcontextprotocol/sdk` server: their callback takes a `RequestHandlerExtra` where this repo's `@modelcontextprotocol/server` v2 passes a `ServerContext`. The two are structurally incompatible and cannot be reconciled without a cast that lies about the shape. The helpers only default the MIME type and tidy the callback signature, so nothing is lost. Do import `RESOURCE_MIME_TYPE` from `@modelcontextprotocol/ext-apps` — it is a plain string constant (`text/html;profile=mcp-app`) and the part that has to be exact.

An App tool is still a normal tool. It must return `content` and `structuredContent` that stand on their own, because a host that ignores `_meta.ui` gets only those — the UI is an enhancement, never the sole path to the answer.

The iframe carries no session cookie, so it cannot call this app's authenticated `/api/**` routes. Everything the UI renders has to arrive in `structuredContent`; anything it loads directly over the network (figure PNGs, for instance) must be listed in the resource's CSP `resourceDomains`, or it fails silently as an empty frame.

Client-side, [app/hooks/use-mcp-app.ts](../../app/hooks/use-mcp-app.ts) holds a module-level singleton `App` instance (one host bridge per iframe) with tool input/result mirrored into `sessionStorage` so state survives navigation and HMR.

## MCP Apps skills

[.claude/skills/](../skills/) vendors four skills from `modelcontextprotocol/ext-apps`, with upstream provenance pinned by hash in `skills-lock.json`: `/add-app-to-server`, `/create-mcp-app`, `/convert-web-app`, `/migrate-oai-app`. Read the relevant one before adding or changing MCP App UI code.

These were originally installed to `.agents/skills/`, which Claude Code does not read. If a skills installer re-runs against `skills-lock.json` and recreates `.agents/skills/`, move the result back under `.claude/skills/` rather than keeping both.

See also: [mcp-tools rule](../rules/mcp-tools.md) — the path-scoped detail (registration mechanics, citation rendering) that auto-loads when you're actually editing `app/mcp/**`.
