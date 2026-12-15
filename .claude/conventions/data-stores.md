# Data stores

A Next.js 15 App Router app with two halves that share this one storage layer:

1. **Ingestion** — a durable workflow that turns an uploaded PDF into a vector index *and* a knowledge graph. See [ingestion-pipeline.md](ingestion-pipeline.md).
2. **Serving** — an MCP server at `/mcp` exposing search tools over that data. See [mcp-server.md](mcp-server.md).

| Store | Accessor | Notes |
| --- | --- | --- |
| Upstash Vector | `vectorIndex` in [lib/vector.ts](../../lib/vector.ts) | chunk text + citation metadata. **Hybrid index** — every upsert needs a `sparseVector` from [lib/sparse.ts](../../lib/sparse.ts) or it is rejected outright; see [ingestion-pipeline.md](ingestion-pipeline.md#embeddings) |
| Neo4j Aura | `readGraph`/`writeGraph`/`withSession` in [lib/graph.ts](../../lib/graph.ts) | driver is a lazily-built `globalThis` singleton, built on first query rather than at import so a config error doesn't take down every workflow step in the route |
| Neon Postgres | `sql` in [lib/db.ts](../../lib/db.ts) | `uploads` (read back by `GET /api/returnKnowledgeBase`), `document_requests`, `schedule_requests`, `ingestion_runs`, `compliance_actions`, `aer_performance`/`aer_metrics`/`aer_sheet_mappings`/`aer_metric_definitions`/`aer_retailers`, `reference_sources` |
| Notion | `@notionhq/client` in [app/api/syncCompliance/route.ts](../../app/api/syncCompliance/route.ts) | source of the Compliance Tracker; read on demand, never at query time |

No table and no index is created by code in this repo — `uploads`, `document_requests` ([db/document_requests.sql](../../db/document_requests.sql)), `ingestion_runs` ([db/ingestion_runs.sql](../../db/ingestion_runs.sql)), `schedule_requests` ([db/schedule_requests.sql](../../db/schedule_requests.sql)), `compliance_actions` ([db/compliance_actions.sql](../../db/compliance_actions.sql)), `aer_performance`/`aer_metrics` ([db/aer_performance.sql](../../db/aer_performance.sql), plus [db/aer_performance_raw_dimensions.sql](../../db/aer_performance_raw_dimensions.sql) for a table that already exists), `aer_sheet_mappings` ([db/aer_sheet_mappings.sql](../../db/aer_sheet_mappings.sql)), `aer_metric_definitions` ([db/aer_metric_definitions.sql](../../db/aer_metric_definitions.sql)), `aer_retailers` ([db/aer_retailers.sql](../../db/aer_retailers.sql)), `reference_sources` ([db/reference_sources.sql](../../db/reference_sources.sql)) and the Neo4j `entity_names` vector index must all already exist in the provisioned services. A new table therefore has to degrade rather than abort when it is absent: recognise the `relation ... does not exist` error, name the `.sql` file to run, and keep the feature that depended on it out of the way of the ones that did not. `lib/documentRequests.ts`, `lib/scheduleRequests.ts`, `lib/ingestionRuns.ts`, `lib/compliance.ts`, `lib/aerPerformance.ts` and `lib/references.ts` all do this. Required env vars live in `.env.local` (gitignored): `UPSTASH_VECTOR_REST_URL`/`_TOKEN`, `NEO4J_URI`/`_USERNAME`/`_PASSWORD`/`_DATABASE`, `DATABASE_URL`, `BLOB_READ_WRITE_TOKEN`, `AI_GATEWAY_API_KEY`, `NOTION_TOKEN`, `NOTION_COMPLIANCE_DATA_SOURCE_ID`. Two are optional and change behaviour by their presence rather than failing without it: `ANTHROPIC_API_KEY` decides whether Anthropic tokens are billed to us or to Vercel credits (see [ingestion-pipeline.md](ingestion-pipeline.md#which-model-runs-where)), and `MCP_INGEST_SECRET` decides whether `submit_schedule` can ingest a workbook directly or can only queue one (see [file-uploads.md](file-uploads.md)) — unset, it refuses every secret.

## CORS

[middleware.ts](../../middleware.ts) applies permissive CORS to everything and short-circuits `OPTIONS`. Its matcher deliberately excludes `/.well-known/workflow/` so the workflow runtime's internal routes are untouched.

## The compliance tracker

`POST /api/syncCompliance` pulls the Notion "Compliance Tracker" — one row per regulatory enforcement action — and writes **three** stores, because each answers a question the others cannot: Upstash so `search_docs` finds an action by what it was about, Neo4j so `search_graph` walks who was penalised by whom for what, and `compliance_actions` so `search_compliance` can return *every* matching row and total the fines. Top-k similarity can do neither of those last two, and on compliance questions a quietly incomplete answer is worse than none.

**Postgres is written last, deliberately.** If the embedding or graph write fails, the previous rows and their `synced_at` still stand, so the tool keeps answering from the last good sync rather than from a half-written one. An empty read from Notion is refused outright rather than treated as a successful sync — wiping the table would answer "no, they have never been fined".

**The graph is built from the columns, with no model call.** That is the one place this data beats the PDF path: `extractGraph` must read prose to find relationships, which is where its free-form relation types come from, while these columns are already a closed vocabulary — so `PENALISED_BY` and `COMMITTED` are consistent by construction and cannot fragment.

**The sync reports which stage failed.** `POST /api/syncCompliance` writes four upstream systems in sequence, and for a while reported every failure of any of them as the same sentence. Finding out that the compliance upsert was sending no sparse vector took a bisection across all three stores — while Upstash had said so exactly, and the route had discarded it. So the response now carries a `stage` (`notion`/`embeddings`/`vectors`/`graph`/`database`) and quotes a provider that diagnosed itself, classified by `describeSyncError` in [lib/syncErrors.ts](../../lib/syncErrors.ts) and checked offline by `pnpm verify:sync-errors`.

This is a deliberate, scoped exception to the [api-routes rule](../rules/api-routes.md) that a handler returns a generic message. That rule protects a browser from connection strings and credentials; this route is gated by `getToken` and `middleware.ts`, so its only reader is the operator, who can already see the logs. `redact()` is the backstop that keeps the exception honest. Do not "fix" this back to a generic string.

Notion property names are asserted before mapping, once per sync. A renamed or retyped property affects every row identically, so the choice is between one loud error and a whole column silently reading as null — which downstream looks like "this action had no regulator" rather than "we failed to read it". `Regulatory Body` is exactly the property that invites this: it renders as "Regula…" in a narrow Notion column.

The pure vocabulary lives in [lib/compliance.ts](../../lib/compliance.ts) and the queries in [lib/complianceStore.ts](../../lib/complianceStore.ts), so the type, id namespace and constants can be imported without `lib/db` constructing a client at module load — the same split as `lib/figures.ts` and `lib/figureCounts.ts`.

## The AER retail performance schedules

The AER republishes Schedules 2, 3 and 4 every quarter as Excel — what each energy retailer reported about customer numbers, complaints, disconnections and hardship. `POST /api/ingestSchedule` turns one workbook into rows in `aer_performance`, and `search_aer_performance` reads them back.

**Postgres, not the vector index** — the same argument the compliance tracker makes. "How many disconnections did AGL report in Victoria last quarter" needs every matching row and arithmetic over them, and top-k similarity can neither promise it has them all nor add them up. The opposite of the [processes](ingestion-pipeline.md#processes) decision, where no aggregate was ever wanted.

**The columns are quarters, not metrics.** This is the shape of a real Schedule 2 sheet, and reading it wrong is the most damaging mistake available here:

```
row 3:  Q4 2022-23 to Q4 2023-24 | Electricity      | Residential
row 4:  National                 | Customer numbers | Customer numbers | ... | Market share
row 5:  Retailer                 | Q4 2022-23       | Q1 2023-24       | ... | Q4 2022-23
row 6:  1st Energy               | 25576            | 25240            | ... | 0.0037
```

The measure is on row 4 and each column is a different **quarter**, named on row 5 — one workbook carries about five. Read as a single header row of metrics, five "Customer numbers" columns collapse onto one `(period, retailer, metric, …)` key and four are silently overwritten by `aer_performance_observation_idx`, leaving a real number from the wrong quarter under a correct-looking label. Nothing downstream could detect it. So `SheetMapping` has `metricRow` **and** `periodRow`, named that way because calling either one "the header" is what produced the mistake; `periodRow: 0` is the single-period shape that other sheets in the same workbook still use.

Fuel, customer segment and jurisdiction are stated in cells *above* the table (`B3`, `C3`, `A4`), not in columns, so `sheetDimensions` takes cell references and a column wins over a sheet-level cell where a sheet does both. Customer segment is a dimension the table did not have: without it the Residential, Small Business and Large sheets share a key and overwrite each other.

**And a dimension can be stated across column groups.** The third shape, and in Schedule 3 the dominant one: **21 of its 29 sheets** have a header row whose labels are written once per column group rather than once per column. `Switch# Standard to Market` is four header levels deep:

```
r3:  (blank) | Electricity ...                         | Gas ...
r4:  Residential x10 | Small Business x10 | Large x10   | Residential x10 ...
r5:  the measure, repeated per quarter
r6:  the quarter per column
```

Read without row 4, the Residential, Small Business and Large groups all write the same `(retailer, metric, period_label, …)` key and two thirds of a 67-column sheet is overwritten with nothing raised — the stacked-block failure turned ninety degrees. Six of Schedule 2's fifteen sheets hit it, and they were being written corrupted until `mappingProblems` started refusing a guaranteed collision.

`dimensionRows` carries it. A column's value is the nearest label at or to its **left**, because the AER mixes two spellings inside one sheet: row 4 repeats its label in every column while row 3 writes it once and leaves the group's remaining cells empty. The carry-forward is bounded by the first mapped column so nothing outside the table leaks in. Precedence is most-specific-first — a per-row column, then the column's group header, then the sheet-level cell or block — and the collision key includes the resolved group, or the check would refuse the very sheets the feature exists to read.

Two rules the prompt now states, because both are judgements only the model can make. A dimension must not be folded into the measure name to keep two columns apart: "Standard to Market" for Residential and for Small Business is one measure with a segment, not two measures, and folding splits a series the schema can hold whole. And where a header is a bare qualifier repeated across groups — `% of Tariffs` sitting beside each tariff type it is a percentage *of* — each needs a distinct descriptive header, since tariff type is not a dimension this schema has.

Not every sheet fits. `Switching` is transposed: rows are quarters, columns are jurisdictions, and there is no retailer axis at all. It cannot be represented here, and being skipped by name with a reason is the right outcome rather than something to force.

**And the rows are several tables.** This is the other half of the same mistake and it cost more. A 323-row Schedule 2 sheet is eight stacked tables, divided by a row that holds a label in the retailer column and no value in any mapped column:

```
rows 6-75    every retailer, National          <- what A4 names, and all it names
row  76      "Jurisdictions"                   <- a divider, not a jurisdiction
rows 77-276  the same retailers x ACT, NSW, QLD, SA, TAS
row  277     "Tier 1 Retailers"                <- a scope change
rows 278-323 National and those five again, for a subset
```

Read as one flat table, every block lands on the same `(schedule, period_label, retailer, metric, jurisdiction, fuel, customer_type)` key and `aer_performance_observation_idx` keeps whichever was written last. AGL's national residential electricity count was stored as **306,896** — the figure from `B313`, in the South Australian block of the Tier 1 section — against **1,518,827** in `B8`. Wrong by 80%, low, with a correct-looking label and a cell reference attached, and nothing downstream able to tell.

So `extractRows` attributes every row to the block it sits in, classifying each header through `blockLabelKind`: a jurisdiction sets it for the rows below, a divider deliberately changes nothing (the next header sets one immediately), a **scope** change drops the rest of the sheet because "a subset of retailers" is a dimension this schema does not have, and an unrecognised header *clears* the current jurisdiction rather than letting rows inherit one they do not belong to — a gap is visible where a wrong attribution is not. The sheet-level cell is only the seed for the first block.

**`NATIONAL` is therefore stored as a jurisdiction, not refused as an aggregate** — even though, for anything that adds up, an aggregate is exactly what it is. Measured: AGL's national residential electricity count in 2022-23 Q4 is 1,518,827 and its ACT, NSW, QLD and SA blocks come to 1,518,827 exactly. Nothing is left over, because Victoria is absent from the whole schedule (Victorian retail reports to the Essential Services Commission), so "National" means the AER's own jurisdictions.

Two things earn it the exception. **It is not an aggregate for a ratio** — AGL's national residential market share is 0.2189 while its four jurisdiction shares sum to 1.008, and a ratio cannot be rebuilt from the parts without the weights, so refusing the national row would destroy every national percentage series with no way back. And **some sheets carry a national block and nothing else** (`Lrg Gas Cust#s & Mkt Contr`), where it is the only row there is. Against that, the alternative is the one already tried: a null jurisdiction, which is what let eight blocks share a key.

**A null jurisdiction is a third scope, not a kind of sub-national.** Found on the first Schedule 3 ingest, and it is the same error wearing different clothes. That workbook's sheets put the national block first *without* a label `blockLabelKind` recognises, so its rows store a null jurisdiction while the blocks below them store real codes. Counted as sub-national, the national figure became part of the sum it is the total of:

```
AGL residential disconnections, 2023-24 Q4
  null  1320   Disconnections Resi!F8      <- the national row
  NSW    740   Disconnections Resi!F76
  SA     412   Disconnections Resi!F165
  QLD    168   Disconnections Resi!F122
                740 + 412 + 168 = 1320
```

The tool reported `total=2640, mixed=false` — exactly double, as one confident number, with the split that exists to prevent this never firing. So `scopeTotals` counts three scopes and refuses a single total whenever more than one is present. The test is "more than one scope" rather than "national and sub-national", because an unlabelled row *can be either*, and a row that might be the total of the others cannot be added to them; refusing is the only answer that is right whichever it turns out to be. The unknown half is reported under its own name, so a reader sees it was counted as neither.

**And the cause was not what the symptom suggested.** Read from the file, Schedule 3's sheet states its scope in exactly the place Schedule 2's does:

```
Schedule 2, Res Elec Cust#s & Mkt Contr
  A3 = Q4 2022-23 to Q4 2023-24   B3 = Electricity   C3 = Residential
  A4 = National                   B4 = Customer numbers ...
  A5 = Retailer                   B5 = Q4 2022-23 ...

Schedule 3, Disconnections Resi
  A3 = Q4 2022-23 to Q4 2023-24   B3 = Residential   C3 = Electricity
  A4 = National                   B4 = Number of residential customers ...
  A5 = Retailer                   B5 = Q4 2022-23 ...
```

`A4` says "National" on both. The whole difference is that `inferMappings` reported that cell as `jurisdictionCell` for one workbook and omitted it for the other — the sheets agree and the mapping of them did not. Note the sheet-level cells are in the *opposite order* between the two, which is the kind of drift that makes a per-sheet mapping necessary in the first place.

So `extractRows` reads `(metricRow, retailer column)` itself when the mapping does not name a jurisdiction cell. That is not an inference about what an unlabelled block means: it reads what the sheet says, in the one place both schedules say it, and uses it **only if the text canonicalises to a real jurisdiction** — `A5` holds "Retailer" on these same sheets and resolves to nothing, which is the behaviour wanted. It only ever fills a null, so a mapping that names the cell still wins and nothing that reads correctly today changes.

The general shape is worth keeping: a dimension the sheet states plainly should be read from the sheet, not depended on a model to relay. The model is needed for *which column means what*, which drifts; `A4` does not drift, and a fallback that reads it costs nothing and removes a whole class of omission.

So the cost is exact rather than hypothetical — a sum over both scopes returns *precisely* double, 3,037,654 for that quarter. `scopeTotals` in [lib/aerPerformance.ts](../../lib/aerPerformance.ts) is where it is paid: `queryAer` splits the same window pass by scope and reports **no single total** when both are present, giving both halves and the reason instead. Note the direction: every other failure described here reads low and shows as a gap, while this one reads high and shows as nothing at all. It is pure, so `pnpm verify:aer` pins it without a database.

**And it happened again, to fuel and customer segment.** The Q4 2025-26 Schedule 2 workbook stored neither on any sheet, and the consequence was larger than the jurisdiction one because six sheets of that workbook differ by nothing else — `Res Elec`, `SmLBiz Elec` and `Lrg Gas Cust#s & Mkt Contr` among them. With neither dimension, all six wrote one `(retailer, metric, period, jurisdiction)` key: **33,212 of 90,968 observations overwrote another** — 36.5%, against 1.3% on the previous release — and the `customer_numbers` figure that survived for AGL's national residential electricity was **1,158**, large gas customers from `Lrg Gas Cust#s & Mkt Contr!F8`, against a true ~1.5 million. Wrong by three orders of magnitude, under a correct-looking label, with a cell reference attached. The same run also produced metric keys like `…_column_group_n_r`: with no segment dimension to carry it, the model folded a column-group reference into the measure name, which is the anti-pattern the prompt names.

So `extractRows` reads them the same way, with one difference that matters. It does **not** read a fixed cell: the order of those two already drifted once — Schedule 2 writes fuel then segment, Schedule 3 the reverse — so it scans the title block above the header and asks the closed vocabularies which of the two each label is. Order-independent by construction, so the drift that caused the omission cannot cause a mis-attribution. Two bounds keep it from being a guess: only rows *above* the header are read, so no data cell can pass for a sheet-level label; and a dimension is filled **only when exactly one** value of it appears, because a title block naming two fuels does not say which the table is about and a guess there is wrong on every row. As with jurisdiction it fills only a null — a named cell that *says* something still wins, a per-row column wins over both. Pinned by `pnpm verify:aer`, including the reversed order, the sister sheet no longer sharing a key, and the two-fuel refusal.

**That fallback shipped and changed nothing, and both reasons are worth keeping.** The re-ingest came back *worse* — 36,068 of 90,968 discarded, against 33,212 — with the same first collision key. No new run was needed to say why: one narrow query for AGL's national `customer_numbers` in 2025-26 Q4 returned the single surviving row carrying `fuel_raw` **and** `customer_type_raw` set to the same string, `"Gas - Large Customers"`.

- **The cell was named, and that disabled the fallback.** `inferMappings` is not deterministic run to run: the run the fallback was written from omitted both cells, and the run after it named one cell — *the same cell* — for both dimensions. The resolution read any non-empty text as an answer, and `??` only falls through on null, so a named cell pre-empted the title block on every sheet. The fallback added for this failure never executed once. A premise about what a model returned does not survive to the next run; the jurisdiction path had always avoided this by requiring its cell to canonicalise.
- **And the label states both dimensions at once.** `canonicalFuel` and `canonicalCustomerType` were whole-string lookups, so `"Gas - Large Customers"` was neither a fuel nor a segment and both canonical columns stored null while the raws survived. They now try the whole label first — `"Electricity and Gas"` is a reading of *dual* and must not be split — then its parts, and accept **only when exactly one distinct key** appears: `"Residential and Small Business"` names two segments and says nothing about which the table is. `canonicalJurisdiction` is deliberately left alone, because its state names and the retailer names collide.

Both halves are pinned now, and the check that matters is the one that was missing: every fixture in the section above leaves `sheetDimensions` empty, so all sixteen of its assertions passed while the bug shipped. **A fixture that never sets the field cannot test what happens when the model does.**

The block structure is recorded from real workbooks in [scripts/fixtures/aer-sheet-blocks.json](../../scripts/fixtures/aer-sheet-blocks.json) and asserted by `pnpm verify:aer-blocks`. That fixture exists because the previous one stopped at row 30 and column 40: it passed every assertion while hiding both the jurisdiction blocks (first header at row 76) and the annual columns (which start past column 40). **A fixture that is smaller than the shape it stands for proves the parser handles the fixture.**

`period_label` is therefore what a number **measures** and `release_label` is which publication stated it. They differ because consecutive releases overlap by four quarters and a later one restates the earlier ones — `replaceScheduleRows` deletes every period a workbook carried rather than just the release's own, so ingest order decides the overlap and the release label makes that auditable. One consequence worth knowing: five quarters per workbook means the full history needs roughly four releases per schedule, not eighteen.

**The model infers the mapping; it never emits a value.** The layout drifts between quarters, so `inferMappings` shows a model the top of each sheet and asks which column is the retailer, which is the jurisdiction, and which hold measurements — a *mapping*, in column letters. `extractAndStore` then reads the cells that mapping names. The numbers come out of the spreadsheet. A transcribed number can be wrong in a way nothing downstream detects, and a fabricated disconnection count served through a tool that reports exact totals is the worst failure available here. A wrong *mapping*, by contrast, is wrong consistently and a spot check catches it.

Three steps rather than one because step boundaries are cost boundaries: inference is the only model call, so a retry of the extraction must not re-pay for it. Both the read and the extract re-open the workbook from Blob rather than passing it between steps, for the reason `extractGraph` re-derives chunks — a Schedule 3 file runs to megabytes and the journal would hold it once per step.

**Inference is capped per sheet, because an uncapped model call takes the whole step with it.** There was no timeout, and a Schedule 2 re-ingest died of it: the step function was killed at its 800-second limit, retried, and killed again, having written nothing and logged nothing at all. `inferMappings` logs only once `mapPool` resolves and `mapPool` awaits every runner, so a single gateway call that accepts and then goes quiet surfaces as a bare `Vercel Runtime Timeout Error` — indistinguishable from a workbook too large to parse. The same failure `fetchFollowingRedirects` needed its per-hop cap for, one layer up.

`INFERENCE_TIMEOUT_MS` bounds each call and every SDK retry under it, so a hung request costs one sheet instead of the run. The number has to fit the step budget rather than merely feel generous: sheets run in waves of `INFERENCE_CONCURRENCY`, so the worst case is `ceil(sheets / 5) × the cap`, and Schedule 3's 29 sheets are six waves — 75 seconds caps inference at 450s and leaves the download and the parse room inside 800s.

**Inference takes 8–16 seconds a sheet, and that number was expensive to get.** The widest Schedule 2 sheet (`Expired - Changed benefits`, 67 columns) infers in 16.3s, the narrowest in 8.1s, against a 75-second cap — roughly four and a half times headroom, which is what a cap on silence wants: wide enough that a working call never trips it, narrow enough that a dead one cannot eat the step.

Getting that number required removing the SDK retry, because a retried error reports neither how long one attempt takes nor what it said. **Two written-down explanations for the outage it was chasing were both wrong** — that the prompt had grown too large, and that the calls were being refused. Neither: the same prompt and the same key later returned in 8–16s, so the condition was transient and upstream and had simply cleared. The retry is back now that the cap is sized from a measurement. Worth remembering before rewriting anything the next time a failure looks structural: **three runs failing identically is not yet evidence of a cause.**

**One attempt, and its duration logged, because three readings of this failure were wrong and all three were wrong through a retry.** The cap above fixed the hang and then every sheet reported `inference timed out after 75s` with `AbortError: Delay was aborted` underneath. The first reading was that the calls were being *refused* and the retry backoff was burying the status code. That is still worth guarding against — `providerDetail` walks the `cause` chain for the `statusCode`/`responseBody` an `APICallError` carries, and a sheet is called a timeout only when there is no provider reply to quote, the same argument `describeSyncError` makes for the compliance route. But it was not what was happening.

What the evidence actually says: with one retry left, five concurrent calls all aborted **within 16 milliseconds of each other**, 75 seconds after the step began. One backoff is about two seconds, so the attempt before it had already consumed ~73 of the 75. The calls are not refused; they do not answer. A retried error can report neither how long one attempt takes nor what it said, and those are the only two facts that decide what to do.

So `maxRetries: 0` while the latency is unknown, and the elapsed milliseconds logged on success as well as failure — sizing a cap needs the distribution, not just the failures, and nothing else records that number. The retry goes back once the cap is sized from a measurement instead of a guess. The lesson generalises past this call: **an instrument that averages over retries cannot measure the thing you are retrying.**

One asymmetry worth knowing while reading such a log: `anthropicByok` degrades when `ANTHROPIC_API_KEY` is *absent* — the call still runs and Vercel pays — but not when the key is present and **rejected**. A missing billing credential is handled; an invalid one is a failure, and it fails every call identically.

**A sheet inference loses is reported by name**, because it was previously invisible in a way the other two are not: a sheet with no mapping never reaches `extractAndStore`, so it is absent from `mappings.length` *and* from `skipped`, and the run said "N data sheets" with nothing to suggest it should have been N+1. The message also distinguishes a timeout from a bad response, since those call for different responses.

**A sheet that parses and yields nothing is named, not counted.** `skipped` only holds mappings that failed validation, so a sheet whose mapping was *accepted* and which then produced no observations fell between the two numbers the run reported — and "29 sheets parsed" can hide ten that contributed nothing. Every column dropped as annual, every row refused as an aggregate, or a retailer column pointing at empty cells all reach that state without raising. `extractAndStore` now logs a per-sheet row count and warns with the names, because only someone looking at the workbook can tell a sheet this app cannot read from one that genuinely holds no observations.

**A mapping is validated against its sheet before a row is written**, by `mappingProblems` in [lib/sheetMapping.ts](../../lib/sheetMapping.ts): every named column must have a header, the header row must hold words rather than numbers (an off-by-one into the data reads the whole sheet against the wrong metrics), no column mapped twice. A sheet whose mapping fails is skipped by name rather than written half-read. `numericValue` refuses to coerce: `""`, `—`, `n/a` and `see note 4` are null, never `0`, because a zero no-one reported is a claim.

**`metric` is canonical, `metric_raw` is verbatim, and renames are the hard part.** The AER ships `Residential customers` for eight quarters and then `Residential customer numbers`. Keyed on the raw header alone that is two metrics: a query returns half the history, and the exact `SUM` the tool advertises comes back **wrong-low with a confident total attached** — a series that looks like it ended rather than one that was renamed. So inference is shown the vocabulary already recorded for that schedule (`knownMetrics`) and asked to match a header to an existing key or declare it new; `aer_metrics.aliases` keeps the trail, prepend-only, and travels in every tool response so a question asked with last quarter's wording still lands. A key that first appears in the latest period is reported as new — by `GET /api/aerSummary`, which derives it from `first_seen` — because it is either new reporting or a missed rename, and auto-merging quietly would be the worse error in the other direction: a split series is visible as a gap, a wrongly merged one is not.

**A `%` is a unit, not punctuation.** `canonicalMetric` normalises a header by collapsing everything non-alphanumeric to `_`, which made `Electricity Residential Contracts Deemed` and `Electricity Residential Contracts % Deemed` **one key**. Two columns of the "Types of contracts" sheet therefore wrote the same observation key, `aer_performance_observation_idx` kept the later, and the share overwrote the count — a ratio of 0.0033 stored where a customer count belonged, in different units from the series it replaced. Twelve metrics lost one of each pair. `%` is now spelled `pct`, so only headers that carry one change key and the rest are untouched.

**The run now says how many observations did not survive.** The insert is `ON CONFLICT DO UPDATE`, so a collision is indistinguishable from an insert at the statement level and nothing raises; `replaceScheduleRows` reported `rows.length` as the number written, which is the number *attempted*. A number that never looks cannot be wrong in the direction that matters. The Schedule 2 ingest said **57,786 written** with **45,876** rows in the table, and the only reason that gap was noticed is that both numbers happened to be readable side by side.

So `observationCollisions` in [lib/aerPerformance.ts](../../lib/aerPerformance.ts) rebuilds the index's key in JS, counts the rows that would overwrite another *before* inserting, and `written` is now the number that will exist.

With the block, `%` and column-group fixes all in, the same workbook extracts the same **57,786** observations and stores **57,046** — so **740 still collide**, down from 11,910, and the run names them with their cells rather than swallowing them:

```
actewagl/customer_numbers/-/2022-23 Q4:
  Lrg Gas Cust#s & Mkt Contr!B22 overwrites Lrg Gas Cust#s & Mkt Contr!B6
```

Note what the key shows: **both sides have a null jurisdiction**, on one sheet, for one retailer and quarter. That is the designed behaviour meeting its cost — an unrecognised block header *clears* the jurisdiction rather than letting rows inherit the block above, so rows under it land on the same null-jurisdiction key as the sheet's first block. A gap is visible where a wrong attribution is not, and 1.3% named with cell references is the shape that invites a fix rather than hiding from one. Unfixed, and the reason it is tolerable is that it is loud. A non-zero count is logged as a warning naming the cells involved and travels on the run. Two guards, because they catch different things: `mappingProblems` refuses two columns of one sheet claiming the same metric and period, which no amount of counting would prevent; the reconciliation catches a collision *between* sheets, which no single sheet's mapping can see. `observationKey` is a copy of a database index, so `pnpm verify:aer` parses the index out of [db/aer_performance.sql](../../db/aer_performance.sql) and asserts it still names the same components — add a dimension to the index without telling the key, and it quietly goes back to counting attempts.

**A definition change under an unchanged name is caught separately, because name matching structurally cannot see it.** If "Disconnections" keeps its name and the AER changes what counts as one, the series does not break and no alias is added. It was invisible because the definition was never in the data — the AER states it on the workbook's notes page, which `inferMappings` classified as "not data" and discarded. That page is now read for `{ term, definition }` pairs in the same model call, and `aer_metric_definitions` keys each one on a hash of its normalised text, so a metric accumulates one row per *distinct* meaning it has ever had. A second row for a metric that already had one is the event, reported as `definitionsChanged` on the run and logged by name. Normalising before hashing means reflowed whitespace, a changed quote style or a different trailing full stop is not a change — those happen every quarter and would bury the one that matters. The capture is not recoverable after the fact: next quarter's workbook states only the new wording, so a quarter that goes uncaptured takes the old definition with it.

The definition text is extracted by a model, which looks like it crosses the line that the model never emits values. It does not: a definition is what the sheet *says*, copied verbatim, and the prompt is explicit that composing one or completing a cut-off sentence is worse than returning none. `source_file`/`sheet_name` is what keeps that honest — a stored definition is checkable against the workbook that stated it, which is the only reason storing model-extracted prose about a regulatory measure is safe at all.

## Making one series one series

`metric`/`metric_raw` survives a renamed column. The dimensions had no such pair: `extractRows` read the retailer, jurisdiction and fuel cells and stored them verbatim, so "Origin" one quarter and "Origin Energy" the next were two retailers — and because `aer_performance_observation_idx` keys on the retailer, two rows that never collided and never deduped. One company's history appearing to stop and another appearing from nowhere.

So the same discipline: `retailer`, `jurisdiction` and `fuel` hold canonical keys, `*_raw` holds the string the workbook used, kept forever because it is the only thing a wrong fold can be recomputed from. `lib/aerDimensions.ts` is pure and checked by `pnpm verify:aer-consistency`.

**It normalises, it does not guess.** Only transformations that cannot change meaning: case, whitespace, punctuation, `&` for `and`, footnote markers, and the legal-entity suffix — so "AGL Energy Ltd", "AGL Energy Limited" and "agl energy" are one key. Brand words are left alone, and `origin` stays distinct from `origin_energy`. Stripping "Energy" would fold "Origin Energy" correctly and turn "EnergyAustralia" into "australia", and **a wrongly merged series is worse than a split one**: a split shows up as a gap in the history, a merge shows up as nothing at all while quietly adding two companies' customers together. Genuine brand equivalence is a judgement for a person, recorded in `aer_retailers` ([db/aer_retailers.sql](../../db/aer_retailers.sql)), which is correctly empty until someone makes it.

Jurisdiction and fuel go onto closed vocabularies and anything unrecognised is **null, not passed through** — an unmapped value sitting in the canonical column would masquerade as one a query could filter on, while the raw string keeps it visible.

**An aggregate row is refused at the door.** A "Total" or "All retailers" row stored as an observation is summed together with the parts it totals, so every figure `search_aer_performance` reports comes back roughly double — carrying the exactness the tool advertises. `isAggregateLabel` catches it in `extractRows` rather than at query time, because excluding it at query time is something every future query would have to remember. The tool computes its own totals with window functions, which is what it already did, so a stored total is pure risk. Note this is the opposite failure from the others here: a split or a missed rename reads *low*, and is visible as a gap; a double reads *high*, and is invisible.

`source_file`, `sheet_name` and `cell_ref` are on every row, and the mapping that produced it is in `aer_sheet_mappings`, joined on `(source_file, sheet_name)`. For a regulatory number, "where did this come from" has to be answerable down to the cell, and "what did we think column E meant" has to be answerable six months later.

**The mapping is stored once per sheet, and getting that wrong filled the database.** It was a `mapping` JSONB column on `aer_performance`, whose own comment said "the mapping the model inferred for this sheet" — but `extractAndStore` passed the whole workbook's mappings array, so each of 45,876 Schedule 2 rows carried all fourteen sheets' mappings. The next ingest failed outright on `could not extend file because project size limit (1024 MB) has been exceeded`, three retries then a `FatalError`, having spent a 1 GB project on roughly 45,000 duplicate copies of one object that nothing ever read back. No join column was needed to fix it: `source_file` and `sheet_name` are already on every observation and are exactly the key a mapping belongs to, so the provenance question is now answered against *that sheet's* mapping rather than all of them. `pnpm verify:aer-projection` asserts the column has not come back, because it would refill the database silently while every number still landed.

**Idempotent per `(schedule, period_label)`, for every period the workbook carried:** `replaceScheduleRows` takes the *set* of periods it is about to write, deletes those slices and re-inserts, so re-ingesting a corrected workbook replaces its quarters rather than doubling every number in them — the discipline `replaceDocumentGraph` and `replaceActions` already follow. A set rather than one period because the columns are quarters: deleting only the release's own while inserting five would leave the other four holding whatever an earlier release put there. The uniqueness key is a `UNIQUE INDEX` rather than a `PRIMARY KEY` because it has to `COALESCE` the nullable dimensions, and Postgres allows an expression in an index but not in a key.

The split is the usual one: vocabulary and the pure helpers in [lib/aerPerformance.ts](../../lib/aerPerformance.ts), queries in [lib/aerPerformanceStore.ts](../../lib/aerPerformanceStore.ts). It is load-bearing here — it is what lets `pnpm verify:aer` feed `extractRows` a hand-written mapping and assert the numbers that come out are the numbers that went in, with no database, no model and no network.

**The deployment has to run in Australia, and that is not a preference.** `aer.gov.au` refuses US-region traffic: measured from Vercel sandboxes in two regions with the same URL and the same request, `iad1` gets curl exit 92 in 0.1s on both IPv4 and IPv6 — Akamai accepting the connection and killing the HTTP/2 stream — while `syd1` returns 200 with the whole 1,040,321-byte workbook. With the project in `iad1`, `submit_schedule` could pass its credential check, reach `downloadToBlob`, and never receive a byte.

The lever is the project's `serverlessFunctionRegion`, set to `syd1`. **Not** `export const preferredRegion` in a route: that steers Edge functions, and a Node serverless function takes its region from the project on every plan below Enterprise. It was tried and deployed, and responses still came back `x-vercel-id: iad1::iad1::…` — the second field is the function region. So this is one of the few settings that genuinely lives outside the code, and `app/mcp/route.ts` carries a comment saying so, because a timing-out AER fetch otherwise looks like a parser problem.

Check it with `x-vercel-id` and nothing else. The runtime logs carry a `region=` field and it reports **`iad1` on a function that is running in `syd1`** — that field is the edge that received the request, not the region that executed. Read literally it says the region fix is not applied, on a deployment where it is; `x-vercel-id: iad1::syd1::…` says both, ingress first and function second.

`fetchFollowingRedirects` caps each hop at 60 seconds for the same reason. Before that cap there was none, and a host that accepts a connection and then says nothing consumed the function's entire 300-second budget before surfacing as a bare `fetch failed` — indistinguishable from a wrong URL. The cap is on *silence*, not on the download, because these are multi-megabyte files on a slow government host; a timeout and a connection failure now each name region refusal as a possible cause.

A workbook arrives either way: uploaded from the browser straight to Blob, or fetched by the server from a URL on the AER's release page through `downloadToBlob` — the same checked fetcher an approved document request uses, told it is looking for a spreadsheet rather than a PDF. See [file-uploads.md](file-uploads.md).

`periodBounds` encodes the Australian financial year: Q1 is July–September of the first year, so `2023-24 Q3` is January–March 2024. It returns null rather than guessing, and the schedule number and period are typed in by the operator rather than read from the file — they are on the release page, not reliably inside the workbook, and a quarter filed under the wrong label is wrong in a way no later query could detect. `.xlsm` is accepted alongside `.xlsx` because the AER actually ships it: Q3 2024-25 was published macro-enabled.

## Reference pages: what the index points at but never holds

Everything else here is a document this app has read. A reference is a page it deliberately has **not** read.

The axis that decides it is how each fails. A regulatory procedure is long and stable, so a copy is faithful for years and `search_docs` answers from its text. API documentation versions, and **stale is its worst failure** — an endpoint that moved last quarter reads exactly like one that did not, so an indexed copy is a confident lie with a citation attached.

So `reference_sources` holds a **descriptor**, not content: what the page covers and which questions it answers. `find_reference` matches a question against that and returns the URL; whoever asked reads the live page. A descriptor ages far more slowly than the page — "documents the NEM Dispatch Bidding API" survives releases that move every endpoint in it.

**The descriptor is supplied, never scraped.** It once said here that this server could not reach the pages worth referencing — that AEMO's developer portal renders client-side and its host does not resolve from every network. That was checked and is wrong: `dev.aemo.com.au` resolves, and an API page like `/nem-dispatch-bidding` returns 200 with ~10 KB of server-rendered prose. Scraping one would work. The correction is recorded rather than quietly deleted because the conclusion did not change and the reason it did not is the part worth keeping.

What a descriptor states is **which questions a page answers**. That is a judgement about the asker, not a property of the page, and no amount of fetching produces it: the page says what the API does, and `find_reference` has to route on what someone would come looking for. The person submitting the URL has read the page and knows why they wanted it. A fetch could reproduce the first half of a descriptor and never the second — and a descriptor that summarises instead of routing is a reading list, which is the failure `find_reference`'s own description is written against.

Reachability is also not something to depend on even where it works. Three requests to that host in one minute returned 200, 404 and a bare connection failure; a scrape that silently caught the third would write a descriptor for an empty shell while looking perfectly indexed — the same class of silent-empty failure that `syncCompliance` refuses a blank Notion read for. Supplying the descriptor removes the dependency rather than handling it.

References arrive two ways — the card on the upload page and the `add_reference` MCP tool — and both start the same durable `indexReferencePage` workflow, so a row added by a person and one added by a model land in the same state. The tool exists because the thing best placed to describe a page is whatever just read one: `find_reference` can only route to pages something registered, and this server cannot read them itself.

**Adding a reference is asynchronous, and the tool says so.** Three steps — row, embedding, vector — because the embedding is the only call that leaves the deployment and a failed vector write must not re-pay for it. The consequence is that `add_reference` returns *queued*, not *indexed*, and `find_reference` may not see the page for a few seconds. Claiming otherwise would have a model add a page and immediately fail to find it. The run reports on the same progress card as every other pipeline (`REFERENCE_STEPS` in [lib/ingestSteps.ts](../../lib/ingestSteps.ts)), and `indexed_at` is what settles the question either way.

**The client fetches, the server routes.** That inversion is the point: the server knows what exists and which of it is relevant, and the client knows how to read a page and usually has the better network path. Neither half can do the other's. `find_reference`'s description therefore states the mechanism outright — these are pointers, fetch them, do not answer from the summary — because a description that merely says "returns relevant URLs" gets treated as a reading list.

Descriptors live in the same hybrid index under `kind = 'reference'` and the id namespace `reference#<name>`, so nothing a chunk, figure, process or compliance action occupies moves. One gap is worth knowing: a document named exactly `reference` produces `reference#figure-0`, which a reference named `figure-0` would also produce — both halves are needed, and `reservedReferenceName` refuses the half this code controls. There is deliberately no exported id *prefix*, because `reference#` is not safe to scan on.

`indexed_at` is set only after the vector write succeeds, and cleared whenever the descriptor changes. A row with a null `indexed_at` is invisible to the tool, which is a state the page shows rather than one you infer from a search that quietly never returns it. One URL may hold only one row — two would split the matches between them — so `reference_sources_url_idx` refuses the second and the route reports it as a 409 naming the clash.
