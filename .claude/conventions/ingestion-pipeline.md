# Ingestion pipeline

`POST /api/upload` starts one `ingestPdf` workflow per file via `start()` from `workflow/api`. The workflow ([app/api/upload/workflow.ts](../../app/api/upload/workflow.ts)) is marked `"use workflow"`; every function in [app/api/upload/steps/](../../app/api/upload/steps/) is marked `"use step"`. `withWorkflow()` wraps the Next config, which compiles those directives into the generated routes under `app/.well-known/workflow/v1/` — those files (and `manifest.json`) are build artifacts, entirely gitignored. Never hand-edit them.

Step order: `createMarkdown` (PDF→Markdown) → `classifyDocument` (what kind of document it is) → `createEmbeddings` (Upstash Vector) → `extractGraph` (Neo4j) → `extractFigures`/`embedFigures` → `extractProcesses` → `recordUpload` (Neon Postgres `uploads` table).

There is no upload step — the browser puts the PDF in Blob before the workflow starts, so `ingestPdf` receives a `BlobInfo` rather than the bytes. See [file-uploads.md](file-uploads.md).

Retry semantics come from the error type: throw `FatalError` from `workflow` to abort the workflow, a plain `Error` to make the step retryable. `pdfReader.ts` uses both deliberately.

`extractGraph` is a separate step from `createEmbeddings` on purpose — extraction is the expensive, flaky part, and retrying it must not re-embed the document. It therefore re-derives chunks from the markdown rather than receiving them.

## The chunking invariant

[lib/chunking.ts](../../lib/chunking.ts) is the single source of truth for chunk boundaries and IDs. `createEmbeddings` and `extractGraph` both call it independently, and `search_graph` stores a `chunkId` on each Neo4j relationship that it later feeds straight to `vectorIndex.fetch()`. If those two steps ever disagree on chunking, every graph hit returns a wrong or missing excerpt. Change `chunkText`/`chunkId` only with a full re-ingest in mind — the table-row splitting added in `splitTableRows` is exactly such a change, and every document predating it keeps the old boundaries until it is re-ingested.

## Which model runs where

Every model id lives in [lib/models.ts](../../lib/models.ts), and the split in it is deliberate.

**There is no `EXTRACTION_MODEL`.** There was, and a single constant covering five calls made moving them one decision when they do not deserve one — they differ by two orders of magnitude in volume and they fail in unrelated ways. So each names its own model and each moved, or did not, for its own reason:

| Constant | Call | Model | Volume |
| --- | --- | --- | --- |
| `MARKDOWN_MODEL` | `createMarkdown` | `anthropic/claude-sonnet-5-5` (env-overridable) | 1 per document |
| `SHEET_MAPPING_MODEL` | `inferMappings` | `anthropic/claude-sonnet-5-5` | ~16 per workbook |
| `PROCESS_MODEL` | `extractProcesses` | `anthropic/claude-sonnet-5-5` | 1 per figure |
| `GRAPH_MODEL` | `extractGraph` | `anthropic/claude-haiku-5-5` | ~80 per document |
| `CONTEXT_MODEL` | `contextualizeChunks` | `anthropic/claude-haiku-5-5` | ~80 per document |
| `CATEGORY_MODEL` | `classifyDocument` | `anthropic/claude-haiku-5-5` | 1 per document |
| `FIGURE_BOX_MODEL` | `extractFigures` | `google/gemini-3.5-flash-lite` | 1 per marked page |

The parse is the one call that runs **once per document**, so it is the one place a stronger model costs a document rather than a document times eighty. It is also the call the rest of the pipeline is *gated* on rather than fed by: `figurePagesFrom` finds pages to rasterise by scanning this Markdown for `[Figure:` markers, so a parse that omits them yields zero figures, zero processes and no error at all. The same PDF has parsed to 60 figures on one run and none on another. Instruction-following on that one marker rule is what the model is chosen for; quality here is not cosmetic, it is the difference between the figure pipeline existing and silently not.

Sonnet for the other two that are *decisions* rather than volume. `inferMappings` decides whether a regulatory number is filed under the right quarter — the AER's columns are periods, and a mapping that reads one header row of metrics collapses five quarters onto one key; `pnpm verify:aer-inference` runs this exact constant against a real sheet and checks five values against the cells they came from. `extractProcesses` transcribes a flowchart into Mermaid, which fails *silently* as an empty iframe, so a weaker model costs diagrams rather than erroring.

Haiku for the two per-chunk calls, which is the tier it exists for: a short bounded task at high volume.

**`contextualizeChunks` needed a code change, not a new string.** It sends the whole document on every call and varies only the trailing chunk, so the step's input is the document times the chunk count. Gemini absorbed that with *implicit* prefix caching; Anthropic caches only up to an explicit `cache_control` breakpoint. The prompt is therefore two message parts — the document carrying the breakpoint, then the chunk — in that order and no other, because caching is prefix *matching*: anything that varies must come after everything that does not. Put the breakpoint at the end of the whole prompt instead and every call writes a distinct entry that nothing reads, which costs **more** than not caching. Both mistakes are silent — correct output, 10× the bill — so `pnpm verify:context-caching` stubs `fetch`, runs the real step and asserts what the SDK would send, and the step logs reads and writes separately per document because write-without-read is the expensive one.

**`extractFigures` is deliberately still Gemini**, the only one that did not move. It returns normalised boxes in Gemini's own `[ymin, xmin, ymax, xmax]` convention, and a box read in the wrong order still falls in range, still passes validation and still produces a plausible PNG — a tall slice down the page with the diagram cut off. There is no error to catch, so moving it means rendering crops and looking at them, not swapping a string.

Two provider limits the parse now has to respect, both handled in `lib/models.ts` and checked offline by `pnpm verify:markdown-model`:

- **Request size, and the two providers disagree.** Both take the PDF inline, base64'd into the body, so request size is the binding limit: Anthropic allows 32 MB (~23 MB of PDF), Gemini 20 MB for inline data (~14 MB). Claude is therefore the *more* permissive path — moving this step to Claude **raised** the largest parseable PDF from ~15 MB to ~23 MB — and that ordering is why there is no fallback: anything too large for Anthropic is too large for Gemini by a wider margin, so sending it there pays for a second request and fails anyway, with a provider error about inline data instead of a sentence naming the limit. Over the ceiling `createMarkdown` throws a `FatalError` carrying both numbers. `maxInlinePdfBytes` derives each ceiling from the provider's request limit rather than storing it, and an unrecognised provider returns null — read as "do not guess", not "unlimited". The limit nobody had encoded is the pre-existing one: `MAX_UPLOAD_BYTES` is 500 MB, so this app has always accepted PDFs it could never parse and found out one provider error at a time.
- **`max_tokens` is required** by Anthropic and defaults low enough to cut a document off mid-sentence, so the parse names `MARKDOWN_MAX_OUTPUT_TOKENS` (128k, the model's documented maximum). `finishReason === "length"` is now a `FatalError`: a truncated parse becomes the document of record for chunks, graph and figure markers, and nothing downstream re-opens the PDF to notice the tail is missing. That is the `syncCompliance` case — a half document answers questions wrongly where a missing one answers none — not the invalid-Mermaid case, where storing the broken artifact keeps the only machine-readable copy.

**The gateway is the transport, not necessarily the payer.** An `anthropic/…` model routed through AI Gateway is paid for with Vercel credits by default. `anthropicByok` attaches request-scoped BYOK (`providerOptions.gateway.byok.anthropic`), so the gateway still routes, retries and records the trace while Anthropic invoices us directly for the tokens. Request-scoped rather than a key saved in the gateway dashboard, because a dashboard setting is invisible from the code and nobody reading a call site could tell who is being billed.

It needs `ANTHROPIC_API_KEY` set in the deployment, and **degrades rather than failing**: with no key the call still runs and Vercel still pays, because a missing billing credential is not a reason to stop ingesting a document. That makes it silent, so `createMarkdown` logs which way each parse went.

Every `anthropic/…` call attaches it: the parse, the sheet mapping, the graph, the contextualization and the processes. `FIGURE_BOX_MODEL` is held back by the box convention above, not by billing.

Two calls cannot move to Anthropic at all, whatever the billing: `google/gemini-embedding-2` (`EMBEDDING_MODEL`) because Anthropic publishes no embedding model, and `cohere/rerank-v3.5` (`RERANK_MODEL`) because it publishes no reranker. **It did not follow that their billing was settled, and this file used to imply it did.** The gateway lists exactly one endpoint for the reranker — `bedrock | cohere/rerank-v3.5`, us-east-1 — so "Cohere" there names who built the model, not who serves it, and an AWS credential pays for it with no model id changing. `bedrockByok` attaches `providerOptions.gateway.byok.bedrock` the same request-scoped way, from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `BEDROCK_REGION` (read ahead of `AWS_REGION`, which the Lambda platform may set itself and would otherwise choose a region by accident).

**No call site picks a provider.** `gatewayByok(model)` is what every call passes, and it asks the model which account pays — Anthropic for `anthropic/…`, AWS for a model the gateway serves from Bedrock, nothing otherwise. Bedrock membership is a **set**, not a prefix test, because Bedrock is an endpoint rather than a namespace: a prefix would offer AWS credentials for Cohere models Bedrock does not serve and withhold them from Bedrock-served models named anything else. `extractFigures` passes it too, and gets `{}` — the point is that if `FIGURE_BOX_MODEL` ever moves, the account that pays moves with it and the call site does not have to be found again.

Absence degrades, the same trade `anthropicByok` makes: no credential means Vercel pays rather than the call failing. **Partial** configuration is different — a key pair with no region is not a credential Bedrock can use, and it is indistinguishable from absence on the invoice — so `byokConfigWarning` names the missing variable and `warnIfByokMisconfigured` says it once per process, since the rerank runs on every query. Pinned offline by `pnpm verify:byok`.

**And BYOK does not get a request past an empty gateway balance.** The gateway "requires a positive credit balance for all requests (including BYOK requests)" — its own words, measured as an HTTP 402 in ~36 ms on every call of a Schedule 3 run that never reached a provider. BYOK decides who pays for tokens, not whether the request is let through, so a drained wallet stops ingestion whatever credentials are attached.

## What kind of document this is

Retrieval cannot tell a rule from a report about that rule, because they are
written in the same words. "Show me the rules" and "show me what was published
about last quarter" return each other's documents, and no amount of top-k
similarity separates them — the distinction is not in the text, it is a fact
*about* the text.

`classifyDocument` asks for it once per document, from the **Markdown rather
than the PDF**: the parse is already banked by the time it runs, so classifying
costs one small call against text that has been paid for, and the same call
reaches a document ingested years ago through `POST /api/classifyDocuments`
without opening a PDF, rendering a page or re-running the parse. Only the
opening `CLASSIFY_CHARS` are shown, because the opening of a regulatory
document is where it says what it is.

**The vocabulary is closed, and that is the whole feature.** A free-form answer
fragments into `Regulatory Guidance`, `Regulation/Guidance` and
`Rules & Regulation`, and a filter for any of them returns part of the corpus
with nothing raised — the failure `canonicalMetric` and `lib/aerDimensions.ts`
each pay for one store over. So [lib/documentCategories.ts](../../lib/documentCategories.ts)
names six categories and `canonicalCategory` is what every write goes through.
It is checked in code after parsing rather than declared in the schema, for the
reason the [workflow-steps rule](../rules/workflow-steps.md) states: a
constraint a provider drops still rejects the response.

Matching is **exact, never substring**. A substring test would read
`Regulation & Rules and Compliance & Enforcement` as a confident answer to a
question the model actually hedged — the `aer.gov.au.evil.com` argument from
[lib/publishers.ts](../../lib/publishers.ts), one domain over — and a label
naming two categories resolves to null for the reason `canonicalFuel` refuses
`Residential and Small Business`.

`category`/`category_raw` is the usual pair: an answer outside the vocabulary
stores a null `category` with the raw string kept, because an unmapped value in
the canonical column would masquerade as one a query could select on, while a
null is a visible absence. The step **never throws** — a document this cannot
classify is a document without a category, which is the state it was already in,
and losing an ingestion over a label would be the worse trade. `recordUpload`
writes it as an `UPDATE` after the row exists rather than widening the INSERTs,
and swallows a missing column: the category is worth having and is never worth
the row.

**It is deliberately not in the vector metadata yet**, and the ordering matters.
The only consumer would be a `search_docs` filter, and every document already
indexed carries no category — a filter added now would silently drop the entire
existing corpus, which is exactly the quietly-incomplete answer this repository
refuses elsewhere. Classify, store, backfill, *then* filter. `pnpm
verify:document-categories` pins the vocabulary offline.

## Embeddings

Always `google/gemini-embedding-2` at `outputDimensionality: 1536`, matching the Upstash index and the Neo4j `entity_names` vector index. The convention is asymmetric: documents embed with `taskType: "RETRIEVAL_DOCUMENT"` and prefix `title: … | text: …`; queries embed with `taskType: "RETRIEVAL_QUERY"` and prefix `task: search result | query: …`. Keep both sides in sync.

**The two provider options are built in one place.** `embeddingOptions(taskType)` in [lib/embedding.ts](../../lib/embedding.ts) is what every embedding call passes, because `{ google: { outputDimensionality, taskType } }` was hand-written at twelve call sites and that spelling carried two different liabilities. The dimension had to agree at all twelve or one writer's vectors are compared against another's — the failure `EMBEDDING_DIMENSIONS` exists to prevent, reintroduced once per copy, and silent, since nothing errors. And the *provider's name* was in every one of them, so moving the model to a provider that names these options differently was twelve edits that all had to agree rather than one — Bedrock serves `cohere/embed-v4.0` at this dimensionality, which is the only realistic alternative, and `amazon/titan-embed-text-v2` does not offer 1536 at all. The helper deliberately does **not** default the task type: which side of the asymmetry a call is on is a property of the call, and a default would quietly supply the wrong one to the next writer that forgets. `pnpm verify:embedding-options` pins it, including that no file outside `lib/embedding.ts` spells the option again — the helper cannot stop a new call site hand-writing the literal, so the check is on the source, the same argument `verify:aer-projection` makes about a column.

**Two writers embed with no task type at all, and that is now a visible argument rather than a missing key.** `extractGraph` and `syncCompliance`'s `embedEntities` write entity names with the provider's default while `search_graph` reads them back as `RETRIEVAL_QUERY` — against the convention, and `extractGraph`'s own comment claims otherwise. It is not corrected in place because it cannot be: changing it puts newly ingested entities in a different space from every entity already in the `entity_names` index, which is a re-index rather than an edit. `embeddingOptions(null)` is therefore a third state, so the next reader finds a decision where they would otherwise find an omission.

**The Upstash index is hybrid, so every upsert must carry a `sparseVector` as well as a dense `vector`.** Upstash rejects a dense-only write outright — `UpstashError: This index requires sparse vectors` — and nothing is indexed. Build it with `sparseVector()` from [lib/sparse.ts](../../lib/sparse.ts), never by hand: it is the single source of truth for tokenisation, and the document side and the query side must tokenize identically or term overlap silently stops matching. Note the asymmetry with the dense side — **sparse takes the plain text, without the `title: … | text: …` prefix**. Every writer follows this: `createEmbeddings` (the contextualized chunk), `embedFigures` (the figure description), `syncCompliance` (the action's `embeddableText`), and `search_docs` on the query side. A new writer that forgets it does not degrade — it fails completely.

## Processes

`extractProcesses` shows each figure to the model and, when it depicts a process, stores the model's **Mermaid** transcription of it. Mermaid is the notation because one artifact serves both readers: `display_process` returns the source, which a model follows directly to answer "what happens if this is rejected?", and the viewer renders the same string as a diagram. A figure that is a bar chart, a photograph or a bare schematic returns `isProcess: false` and is skipped.

The model writes the diagram — the rules it must follow (synthetic `n0`/`n1` ids, every label quoted, `&quot;` for an embedded quote) are stated in the prompt, not imposed afterwards. What the code does is *check*: [lib/mermaidCheck.ts](../../lib/mermaidCheck.ts) validates the result, and a failure gets **one repair round** with the specific complaint fed back. This matters because invalid Mermaid does not throw anywhere useful — it renders as an empty frame in the host's iframe with nothing saying why. `end` is the trap worth knowing: it closes a `subgraph`, and most process diagrams have a box labelled "End". A diagram that survives neither validation nor repair is still stored, flagged `mermaidValid: false`, and shown as the figure crop instead — dropping it would lose the only machine-readable copy of the process.

Processes are additive, like figures: their own id namespace (`${fileName}#process-${n}`, see [lib/processes.ts](../../lib/processes.ts)), so no chunk id moves and the `chunkId`s on Neo4j relationships keep resolving. They live only in the vector index — deliberately no table of their own, for the reason [lib/figureCounts.ts](../../lib/figureCounts.ts) gives about counts: a record kept beside the index is a claim about the index that nothing keeps true. Top-k finds the right process and an id-prefix scan lists a document's, which is everything this needs; compliance actions needed Postgres because they needed aggregates over every row, and a process never does.

`POST /api/extractProcesses` re-scans a document's existing figures. It reads them from the index and never opens the PDF, renders a page or re-runs the Markdown parse — so it reaches documents ingested before this existed, and it is cheap enough to re-run whenever the prompt changes. What gets embedded is the text *on* the diagram (`nodeLabels`), not the Mermaid source: the ids are synthetic and the syntax is noise, while the box and arrow labels are the words a question actually uses.

## Graph shape

`extractGraph` writes exactly what `search_graph` reads: `(:Entity {name, type, embedding})` joined by `[:RELATES {type, description, chunkId, sourceDoc}]`. Writes are idempotent per document — `replaceDocumentGraph` deletes that document's edges, MERGEs entities (shared across documents), recreates edges, then prunes orphaned entities. Entities with no edges are never persisted, since `search_graph`'s `MATCH` can't reach them.

Cypher can't parameterize variable-length bounds, so `maxHops` is schema-clamped to 1–2 and interpolated into the query string. Keep it clamped.

See also: [workflow-steps rule](../rules/workflow-steps.md) (durability/retry mechanics, path-scoped to the workflow files) and [data-stores](data-stores.md) (the accessors these steps write through).
