/**
 * Is the auto-ingest gate still a gate?
 *
 *   pnpm verify:publishers
 *
 * `request_document` will, with `autoIngest: true`, fetch a URL from inside the
 * deployment and start a full ingestion — one Sonnet parse and roughly eighty
 * Haiku calls, ending in a document `search_docs` cites with a blob URL. `/mcp`
 * is public, so the only thing bounding *what* can enter the corpus that way is
 * the host allowlist in lib/publishers.ts. A secret would bound who; it would
 * not bound what, which is the half that matters.
 *
 * Everything here is pure: no network, no credentials, no database. Three
 * sections, because three separate pieces have to hold:
 *
 *   1. **The allowlist matches exactly.** A suffix match would let
 *      `aer.gov.au.evil.com` through — a host an attacker owns outright. This
 *      is the assertion the file exists for.
 *   2. **A URL already ingested is recognised.** Production carries two
 *      byte-identical duplicate pairs that a browser's `-2`/`-3` download
 *      suffix walked straight past the name check, so matching on the name
 *      alone is known-insufficient.
 *   3. **The parse ceiling actually binds.** `downloadToBlob`'s default cap is
 *      `MAX_UPLOAD_BYTES` (500 MB) while the parse dies above ~23 MB, so if the
 *      tighter bound ever stops being the one passed, the only symptom is a
 *      provider error deep inside `createMarkdown` on a file already in Blob.
 *   4. **A failure says which failure it was.** The reason is written once, to
 *      `status_detail`, and read back months later; a sentence that fits every
 *      cause equally is the same as having stored nothing. A row from
 *      2026-09-16 reading "Could not fetch the document" is what this section
 *      was written from.
 *   5. **An unattended ingest cannot overwrite a human's pending request.** It
 *      could: the duplicate branch resolved that row and repointed its
 *      `source_url` at the caller's URL, so a model could approve a review item
 *      and silently change which document it was for. The decision now lives in
 *      `pendingDuplicateAction` precisely so a pure check can reach it — the
 *      rest of that branch is control flow in the tool body, which this file
 *      cannot see.
 *   6. **A claim left by a dead run is not "already ingesting".** The
 *      concurrency guard refuses a second caller by colliding on
 *      `ingestion_runs`' primary key, and nothing clears that row on failure —
 *      so the refusal claimed a document was on its way for as long as the row
 *      stood, while `ingestion_status` read the same row and said the run had
 *      failed. `claimState` is the reconciliation, and like the one above it is
 *      pure so that this file can reach it.
 *   7. **A document is judged by its own run.** `ingestion_status` took one
 *      `markedPages` from the first run in the result set and applied it to
 *      every document in the response, so one guideline reported both
 *      `complete` and `incomplete` from the same row, minutes apart, with the
 *      *other* document's reason attached. `markedPagesFor` pairs a document
 *      with the run that names it; this section pins both directions, since a
 *      pairing that is merely eager would put the shared scalar back under a
 *      different name.
 *   8. **Identity is the URL, not the prose title.** Two measured failures,
 *      opposite in direction and identical in cause. A coverage score over
 *      title tokens *refused* a document the corpus did not hold, because the
 *      AER names a whole family of instruments from one template and the only
 *      distinguishing token was the one that did not match. And the pending
 *      queue, keyed on `LOWER(TRIM(title))`, *admitted* a second row for a
 *      file a person had already queued, because one leading "AER " makes two
 *      titles. Both had an exact URL in hand. `indexedDocumentDecision` and
 *      `matchPendingRequest` are pure for the usual reason, and the ordering
 *      assertion is the one that matters: the exact check must answer before
 *      the fuzzy one, which is the bug underneath the first measurement.
 *   9. **The same matcher reached `ingestion_status`, and there it is worse.**
 *      Asked about one chapter of a series by run id, the tool returned the
 *      *next* chapter's row — 46 chunks, 23 figures, `verdict: "complete"` —
 *      for a run still on step 0 of 9. A caller reads that and stops. So
 *      `matchStatusDocuments` separates the three exact kinds of evidence from
 *      token overlap, and this section pins that a sibling never reaches
 *      `certain` while every exact route still does, including when the
 *      sibling scores higher than the real match.
 *  10. **"How long has this been running" is not a field.** A wedged parse
 *      reported `attempt: 2` with `startedAt` still at the original start, so
 *      the step record's own timestamp measures the whole step and not the try
 *      in flight. `attemptTiming` takes the latest usable lower bound from the
 *      three timestamps the journal does carry and says which one it used —
 *      and where the answer can only be the step's own start on a retried step,
 *      it says the figure spans every attempt. That last flag is the assertion
 *      this section exists for: an over-estimate read as the current attempt is
 *      exactly the input that would make a time-based guard act early.
 *  11. **A step past the budget was killed, whatever the journal says.** Four
 *      parses the platform had already stopped all reported `running` with an
 *      elapsed figure past 800s, because a killed function does not get to
 *      write that it stopped. `pastStepBudget` reads that, and reads it only
 *      off an attempt-scoped figure — the point 10 over-estimate is the first
 *      input that would have made it call a live attempt dead.
 */
import {
  AUTO_INGEST_HOSTS,
  AUTO_INGEST_PUBLISHERS,
  isAutoIngestable,
  publisherForUrl,
} from "@/lib/publishers";
import {
  indexedDocumentDecision,
  matchIngestedUrl,
  matchPendingRequest,
  matchStatusDocuments,
  normalizeSourceUrl,
  pendingDuplicateAction,
} from "@/lib/documentRequests";
import { MARKDOWN_MODEL, maxInlinePdfBytes } from "@/lib/models";
import { MAX_UPLOAD_BYTES } from "@/lib/upload";
import {
  attemptTiming,
  STEP_BUDGET_MS,
  claimState,
  ingestionVerdict,
  markedPagesFor,
} from "@/lib/ingestSteps";
import {
  DocumentFetchError,
  describeFetchFailure,
  isFetchRefusal,
} from "@/lib/fetchDocument";

let failed = false;
const fail = (message, detail) => {
  failed = true;
  console.log(`FAIL  ${message}${detail ? `\n      ${detail}` : ""}`);
};
const pass = (message) => console.log(`ok    ${message}`);
const check = (message, ok, detail) => (ok ? pass(message) : fail(message, detail));

// ---------------------------------------------------------------------------
console.log("\nThe allowlist");
// ---------------------------------------------------------------------------

check(
  "the allowlist is not empty",
  AUTO_INGEST_PUBLISHERS.length > 0,
  "an empty list would make every autoIngest request queue, which is safe but silently useless"
);

check(
  "an allowlisted host is ingestable",
  isAutoIngestable("https://www.aer.gov.au/-/media/files/some-document.pdf"),
  `AUTO_INGEST_HOSTS = ${AUTO_INGEST_HOSTS.join(", ")}`
);

check(
  "the publisher is named, so a response can say whose document it is",
  publisherForUrl("https://www.aer.gov.au/x.pdf")?.name?.length > 0
);

// The whole reason the match is `===` and not `endsWith`.
for (const hostile of [
  "https://aer.gov.au.evil.com/x.pdf",
  "https://www.aer.gov.au.evil.com/x.pdf",
  "https://notaer.gov.au/x.pdf",
  "https://evil.com/?u=https://www.aer.gov.au/x.pdf",
  "https://evil.com/www.aer.gov.au/x.pdf",
  "https://evil.com#www.aer.gov.au",
]) {
  check(`refused: ${hostile}`, !isAutoIngestable(hostile));
}

check(
  "http:// is refused even on an allowlisted host",
  !isAutoIngestable("http://www.aer.gov.au/x.pdf"),
  "a cleartext fetch is interceptable, and the corpus cites what comes back as a regulatory source"
);

// Measured, not assumed: the deployment gets 403 from Cloudflare on every
// aemo.com.au path, static PDFs included. Listing a host is a claim this app
// can reach it, so a host it cannot reach does not belong here even though the
// documents would be welcome. See the header of lib/publishers.ts.
for (const aemo of [
  "https://www.aemo.com.au/-/media/files/some-procedure.pdf",
  "https://aemo.com.au/x.pdf",
  "https://dev.aemo.com.au/x.pdf",
]) {
  check(`AEMO is absent: ${aemo}`, !isAutoIngestable(aemo));
}

// A malformed URL is a caller mistake, not a crash: `request_document` is
// unauthenticated, and a throw here would surface as a tool error rather than
// as the queued request the contract promises.
for (const junk of ["", "not a url", "://", "https://", "javascript:alert(1)", "file:///etc/passwd"]) {
  let threw = false;
  let result = null;
  try {
    result = isAutoIngestable(junk);
  } catch {
    threw = true;
  }
  check(`malformed input returns false rather than throwing: ${JSON.stringify(junk)}`, !threw && result === false);
}

// ---------------------------------------------------------------------------
console.log("\nHave we already ingested this URL?");
// ---------------------------------------------------------------------------

const indexed = [
  { name: "frc-b2b-system-interface-definitions-v54-clean.pdf", sourceUrl: "https://www.aer.gov.au/files/frc-b2b.pdf" },
  { name: "guide-to-cdr-apis.pdf", sourceUrl: null },
];

check(
  "the same URL is recognised",
  matchIngestedUrl("https://www.aer.gov.au/files/frc-b2b.pdf", indexed) ===
    "frc-b2b-system-interface-definitions-v54-clean.pdf"
);
check(
  "a tracking query does not make it a different document",
  matchIngestedUrl("https://www.aer.gov.au/files/frc-b2b.pdf?utm_source=x", indexed) !== null
);
check(
  "a trailing slash does not make it a different document",
  matchIngestedUrl("https://www.aer.gov.au/files/frc-b2b.pdf/", indexed) !== null
);
check(
  "a different path on the same host is a different document",
  matchIngestedUrl("https://www.aer.gov.au/files/other.pdf", indexed) === null,
  "AEMO publishes the same basename under several paths, so the path has to count"
);
check(
  "a row with no source_url never matches",
  matchIngestedUrl("https://www.aer.gov.au/files/anything.pdf", [{ name: "x.pdf", sourceUrl: null }]) === null,
  "every pre-existing upload has a null source_url; treating null as a wildcard would block every new URL"
);
check("a malformed URL normalises to null rather than throwing", normalizeSourceUrl("not a url") === null);

// ---------------------------------------------------------------------------
console.log("\nThe parse ceiling");
// ---------------------------------------------------------------------------

const ceiling = maxInlinePdfBytes(MARKDOWN_MODEL);
check(
  "the parse model declares an inline ceiling",
  typeof ceiling === "number" && ceiling > 0,
  `maxInlinePdfBytes(${MARKDOWN_MODEL}) = ${ceiling}`
);
check(
  "the parse ceiling is the binding one, not MAX_UPLOAD_BYTES",
  typeof ceiling === "number" && ceiling < MAX_UPLOAD_BYTES,
  `ceiling ${ceiling} vs MAX_UPLOAD_BYTES ${MAX_UPLOAD_BYTES} — if this ever inverts, the cap passed to downloadToBlob stops mattering`
);

// ---------------------------------------------------------------------------
console.log("\nDid the ingestion land?");
// ---------------------------------------------------------------------------
// The clause that is easy to get wrong is the third: a document with no
// figures is *correct* when its Markdown marked no figure pages, and
// `guide-to-cdr-apis.pdf` (59 chunks, 0 figures) is that document.

check(
  "no uploads row is incomplete",
  ingestionVerdict({ recorded: false, chunks: 0, figures: 0, markedPages: 0 }).verdict === "incomplete"
);
check(
  "a row with no chunks is incomplete, however cleanly the workflow finished",
  ingestionVerdict({ recorded: true, chunks: 0, figures: 3, markedPages: 3 }).verdict === "incomplete"
);
check(
  "chunks and figures is complete",
  ingestionVerdict({ recorded: true, chunks: 98, figures: 60, markedPages: 40 }).verdict === "complete"
);
check(
  "a figureless document whose Markdown marked no figures is complete",
  ingestionVerdict({ recorded: true, chunks: 59, figures: 0, markedPages: 0 }).verdict === "complete",
  "guide-to-cdr-apis.pdf is legitimately figureless; demanding figures would report every prose-only document as broken"
);
check(
  "marked pages with no figures stored is incomplete",
  ingestionVerdict({ recorded: true, chunks: 98, figures: 0, markedPages: 12 }).verdict === "incomplete",
  "this is the observed silent failure: a parse that wrote markers, and a figure pipeline that stored nothing"
);
check(
  "no figures and no run left to ask is unverified, not either verdict",
  ingestionVerdict({ recorded: true, chunks: 98, figures: 0, markedPages: null }).verdict === "unverified",
  "'no diagrams' and 'the figure pipeline did nothing' are indistinguishable without markedPages"
);
check(
  "every verdict explains itself",
  [
    { recorded: false, chunks: 0, figures: 0, markedPages: 0 },
    { recorded: true, chunks: 1, figures: 0, markedPages: null },
    { recorded: true, chunks: 1, figures: 1, markedPages: 1 },
  ].every((e) => ingestionVerdict(e).because.length > 10)
);

// --- 4. Why did it fail? --------------------------------------------------
// The reason survives in exactly one place, so it has to be the reason and not
// a category. The case that was wrong in production is the *wrapped* refusal:
// `cappedStream` errors the stream and `put` rejects with its own error around
// it, so an `instanceof` test on the top-level error misses the single most
// informative failure on this path.
console.log("\nWhy did it fail?");

const refusal = new DocumentFetchError("Source returned 403 Forbidden");

check(
  "a refusal is quoted, not categorised",
  describeFetchFailure(refusal) === "Source returned 403 Forbidden",
  "a caller needs the status code to know whether retrying is pointless"
);
check("a refusal is recognised as one", isFetchRefusal(refusal));

const wrapped = new Error("Vercel Blob: upload failed", { cause: refusal });
check(
  "a refusal wrapped by the Blob client is still the refusal",
  describeFetchFailure(wrapped) === "Source returned 403 Forbidden",
  "this is the regression: `put` rewraps the size-cap refusal and the reason was lost"
);
check("a wrapped refusal is recognised as one", isFetchRefusal(wrapped));
check(
  "a refusal two causes deep is still found",
  describeFetchFailure(new Error("outer", { cause: wrapped })) === "Source returned 403 Forbidden"
);

// Identity can break where shape does not: two copies of lib/fetchDocument in
// one bundle would defeat `instanceof` and the symptom would be precisely the
// blindness this file is about.
class LookalikeError extends Error {
  name = "DocumentFetchError";
}
check(
  "a refusal is matched by shape as well as identity",
  describeFetchFailure(new LookalikeError("Document exceeds the 23 MB limit")) ===
    "Document exceeds the 23 MB limit"
);

const unexpected = Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" });
const described = describeFetchFailure(unexpected);
check(
  "an unexpected failure names what threw and its code",
  described.includes("TypeError") && described.includes("ECONNRESET"),
  "'Could not fetch the document' is what this replaces"
);
check(
  "an unexpected failure says it was not the source refusing",
  described.includes("not a refusal") && described.includes("logs"),
  "otherwise it reads as the source's fault and the operator looks in the wrong place"
);
check("an unexpected failure is not reported as a refusal", !isFetchRefusal(unexpected));
check(
  "a code on the cause is still found",
  describeFetchFailure(new Error("terminated", { cause: Object.assign(new Error("x"), { code: "UND_ERR_SOCKET" }) }))
    .includes("UND_ERR_SOCKET")
);

// The two bounds that make quoting safe at all, given `ingestion_status`
// serves this column over the unauthenticated /mcp endpoint.
check(
  "a token-shaped string is redacted out of a quoted refusal",
  !describeFetchFailure(
    new DocumentFetchError("rejected: Bearer abcdef0123456789abcdef0123")
  ).includes("abcdef0123456789abcdef0123"),
  "redaction is the control here, not a belt-and-braces"
);
check(
  "a long message is clamped",
  describeFetchFailure(new DocumentFetchError("x".repeat(4000))).length <= 300
);
check(
  "a self-referencing cause chain terminates",
  (() => {
    const loop = new Error("loop");
    loop.cause = loop;
    return typeof describeFetchFailure(loop) === "string";
  })()
);
check(
  "a non-Error is described rather than thrown on",
  describeFetchFailure("something went wrong").includes("something went wrong")
);

// ---------------------------------------------------------------------------
// 5. An unattended ingest cannot overwrite a human's pending request
// ---------------------------------------------------------------------------
console.log("\nWhat may an auto-ingest do to a pending row?");

const AER_PDF = "https://www.aer.gov.au/system/files/2026-08/draft.pdf";

check(
  "the same URL resolves the row",
  pendingDuplicateAction(AER_PDF, AER_PDF) === "resolve",
  "the human asked for this exact document and it is now being ingested"
);
check(
  "the same URL through a query string and trailing slash still resolves",
  pendingDuplicateAction(AER_PDF + "?utm_source=x", AER_PDF + "/") === "resolve",
  "normalizeSourceUrl is what decides identity here, not string equality"
);
check(
  "a row with no URL is filled",
  pendingDuplicateAction(null, AER_PDF) === "fill",
  "null held no information, so provenance is added rather than replaced"
);
check("an empty-string URL is filled", pendingDuplicateAction("   ", AER_PDF) === "fill");
check(
  "a DIFFERENT URL is refused",
  pendingDuplicateAction(
    "https://www.aer.gov.au/system/files/2025-11/consultation.pdf",
    AER_PDF
  ) === "refuse",
  "two documents under one title is a human's decision, and the stored URL stands"
);
check(
  "a different host is refused",
  pendingDuplicateAction("https://example.com/draft.pdf", AER_PDF) === "refuse"
);
check(
  "an unparseable stored URL is refused, not treated as empty",
  pendingDuplicateAction("not a url at all", AER_PDF) === "refuse",
  "it is still a string someone wrote down; overwriting it would destroy it"
);
check(
  "an unparseable incoming URL is refused",
  pendingDuplicateAction(AER_PDF, "not a url at all") === "refuse"
);
check(
  "the decision never returns anything but the three it documents",
  ["resolve", "fill", "refuse"].includes(pendingDuplicateAction(AER_PDF, AER_PDF)) &&
    ["resolve", "fill", "refuse"].includes(pendingDuplicateAction(null, AER_PDF)) &&
    ["resolve", "fill", "refuse"].includes(pendingDuplicateAction("x", AER_PDF))
);

// ---------------------------------------------------------------------------
console.log("\nWhat does an existing claim row mean?");
// ---------------------------------------------------------------------------
// The guard is right to refuse a second run over one document. What it got
// wrong was the sentence: nothing deletes a claim when a run dies, so "already
// being ingested" outlived every run that failed. Two tools read the one row
// and gave opposite answers; this is the half that decides which is true.

check(
  "a running run is a live claim, and refusing a second one is correct",
  claimState({ status: "running" }) === "running"
);
check(
  "a pending run counts as live too",
  claimState({ status: "pending" }) === "running",
  "it is about to write; a takeover here is the collision the guard exists to stop"
);
check(
  "a failed run is stopped, not in flight",
  claimState({ status: "failed" }) === "stopped",
  "this is the regression: it used to report the document as on its way"
);
check(
  "a cancelled run is stopped as well",
  claimState({ status: "cancelled" }) === "stopped"
);
check(
  "a completed run leaves a leftover row, not a claim",
  claimState({ status: "completed" }) === "finished",
  "clearIngestionRun is best-effort, so the row can outlive the document"
);
check(
  "a run the runtime has forgotten is unknown, not stopped",
  claimState({ status: "unknown" }) === "unknown",
  "a long-finished success and a run that died are indistinguishable once aged out"
);
check(
  "no progress at all is unknown, not a licence to proceed",
  claimState(null) === "unknown",
  "a row with no run id, or a progress read that failed, means this app cannot tell"
);
check(
  "every run status the runtime reports lands in one of the four states",
  ["pending", "running", "completed", "failed", "cancelled", "unknown"].every((status) =>
    ["running", "finished", "stopped", "unknown"].includes(claimState({ status }))
  ),
  "the statuses are IngestRunStatus in full — a new one must be classified, not defaulted"
);
check(
  "only a live run is ever called live",
  ["failed", "cancelled", "completed", "unknown"].every(
    (status) => claimState({ status }) !== "running"
  ),
  "the refusal's text is built from this, so a wrong 'running' is a false claim"
);

// ---------------------------------------------------------------------------
console.log("\nWhich run is this document's run?");
// ---------------------------------------------------------------------------

// The two runs from the measurement in lib/ingestSteps: same workbook of
// guidelines, ingested the same night, differing in exactly the field that
// decides a figureless document's verdict.
const transmission = "Ring-fencing guideline (electricity transmission) - version 5 - Feb 2025_1.pdf";
const distribution = "Ring-fencing guideline (electricity distribution) - version 4 - Feb 2025.pdf";
const runs = [
  { outcome: { fileName: distribution, figureReport: { markedPages: 0 } } },
  { outcome: { fileName: transmission, figureReport: { markedPages: 1 } } },
];

check(
  "a document takes the marked-page count from the run that names it",
  markedPagesFor(transmission, runs) === 1,
  "the distribution run is first in the list and reports 0; order must not decide this"
);
check(
  "...and its sibling takes its own, not the first one found",
  markedPagesFor(distribution, runs) === 0
);
check(
  "a document no run names is not judged against another's count",
  markedPagesFor("guide-to-cdr-apis.pdf", runs) === null,
  "null is what ingestionVerdict reports as unverified — the honest answer, not a figure failure"
);
check(
  "the two measured verdicts no longer contradict each other",
  ingestionVerdict({
    recorded: true,
    chunks: 42,
    figures: 0,
    markedPages: markedPagesFor(transmission, runs),
  }).verdict === "incomplete" &&
    ingestionVerdict({
      recorded: true,
      chunks: 47,
      figures: 0,
      markedPages: markedPagesFor(distribution, runs),
    }).verdict === "complete",
  "transmission marked a page and stored no figure; distribution marked none, so having none is right"
);
check(
  "names are compared the way ingestion_runs is keyed, not byte for byte",
  markedPagesFor(`  ${transmission.toUpperCase()}  `, runs) === 1,
  "a file name reaches this from the uploads row, the run's return value and the query"
);
check(
  "a run carrying a report but no name pairs with nothing",
  markedPagesFor(transmission, [{ outcome: { figureReport: { markedPages: 7 } } }]) === null,
  "this is the old behaviour exactly: an unattributed count applied to whoever asked"
);
check(
  "a run that names this document but carries no report is not a zero",
  markedPagesFor(transmission, [{ outcome: { fileName: transmission } }]) === null,
  "zero means the Markdown marked no figures, which is a claim; absent means nobody said"
);
check(
  "no runs at all is null, not a verdict",
  markedPagesFor(transmission, []) === null
);
check(
  "a run with no outcome does not throw",
  markedPagesFor(transmission, [{ outcome: null }, ...runs]) === 1,
  "an incomplete or aged-out run sits in the same array as a completed one"
);
check(
  "an empty file name matches no run",
  markedPagesFor("   ", runs) === null
);

// ---------------------------------------------------------------------------
// 8. Identity is the URL, not the prose title
// ---------------------------------------------------------------------------
console.log("\nIdentity is the URL, not the prose title");

// The measured refusal. The elision in the logged file name is the report's;
// what this fixture has to reproduce is the coverage it scored (0.8), which is
// every token of the request but `reliability` — the one that identifies it.
const gasPipelines =
  "AER - Compliance procedures and guidelines final decision - gas pipelines - 17 December 2024.pdf";
const retailLaw = "Final (Retail Law) Compliance procedures and guidelines.pdf";
const reliability = "AER Reliability Compliance Procedures and Guidelines";
const reliabilityUrl =
  "https://www.aer.gov.au/system/files/2025-08/reliability-compliance-procedures-and-guidelines.pdf";

const corpus = [
  { name: gasPipelines, sourceUrl: "https://www.aer.gov.au/system/files/gas-pipelines.pdf" },
  { name: retailLaw, sourceUrl: null },
];

const reliabilityDecision = indexedDocumentDecision(reliability, reliabilityUrl, corpus);
check(
  "a sibling in the same template family does not refuse the request",
  reliabilityDecision.kind === "maybe",
  "four of five tokens matched and the fifth was the only one that identified it; " +
    "this was refused outright, and the same document ingested fine under a longer title"
);
check(
  "...and the sibling still rides along as advice",
  reliabilityDecision.kind === "maybe" &&
    reliabilityDecision.matches.some((m) => m.name === gasPipelines && m.coverage === 0.8),
  "the measured 0.8; a refusal left no row at all, so the gap it made was invisible"
);
check(
  "a near-match with no URL at all is still only advice",
  indexedDocumentDecision(reliability, null, corpus).kind === "maybe"
);

// The ordering. A URL already ingested is the exact question and has to answer
// first — it was asked second, after the token score had already returned.
const sameUrl = [
  { name: "Something Else Entirely.pdf", sourceUrl: reliabilityUrl },
  { name: reliability + ".pdf", sourceUrl: null },
];
const exact = indexedDocumentDecision(reliability, reliabilityUrl, sameUrl);
check(
  "an ingested URL answers before any title score",
  exact.kind === "same-document" && exact.via === "url" && exact.name === "Something Else Entirely.pdf",
  "the second row covers every token of the title; the URL still wins, and names its own row"
);
check(
  "a URL match is reported as a URL match",
  exact.kind === "same-document" && exact.via === "url"
);

// The title bar that remains: every token accounted for, not 60% of them.
const fullCover = indexedDocumentDecision(
  "Better Bills Guideline",
  null,
  [{ name: "AER Better Bills Guideline Version 2 - June 2024.pdf", sourceUrl: null }]
);
check(
  "a name accounting for every token of the request is the same document",
  fullCover.kind === "same-document" && fullCover.via === "title"
);
check(
  "a name one token short of the request is not",
  indexedDocumentDecision("Better Bills Guideline Victoria", null, [
    { name: "AER Better Bills Guideline Version 2 - June 2024.pdf", sourceUrl: null },
  ]).kind === "maybe"
);
check(
  "nothing similar is an empty advisory list, not a refusal",
  (() => {
    const d = indexedDocumentDecision("Gas Statement of Opportunities", null, corpus);
    return d.kind === "maybe" && d.matches.length === 0;
  })()
);
check(
  "an unparseable URL falls through to the title rather than matching garbage",
  indexedDocumentDecision(reliability, "not a url", corpus).kind === "maybe"
);

// The mirror: one URL, two pending rows, because the queue's key is the title.
const queued = [
  {
    id: "552a045c",
    title: "Network Exemptions Guideline (Version 7) - August 2025",
    sourceUrl:
      "https://www.aer.gov.au/system/files/2025-08/Network%20Exemptions%20Guideline%20(version%207)%20-%20August%202025.pdf",
  },
];
const askedAs = "AER Network Exemptions Guideline (Version 7) - August 2025";
check(
  "a pending row is found by its URL when the title differs by one word",
  matchPendingRequest(askedAs, queued[0].sourceUrl, queued)?.id === "552a045c",
  "one leading \"AER \" held two rows for one file; the human's sat pending while the second ingested"
);
check(
  "...and a URL-matched row resolves rather than refusing",
  pendingDuplicateAction(queued[0].sourceUrl, queued[0].sourceUrl) === "resolve",
  "which is what attaches that three-month-old row to the run instead of orphaning it"
);
check(
  "the query string and a trailing slash do not make a second row",
  matchPendingRequest(askedAs, queued[0].sourceUrl + "/?utm_source=release-page", queued)?.id ===
    "552a045c"
);
check(
  "an exact title still wins over a URL on another row",
  matchPendingRequest(askedAs, queued[0].sourceUrl, [
    { id: "title-row", title: askedAs, sourceUrl: null },
    ...queued,
  ])?.id === "title-row",
  "the unique index is on the title, so that is the row an INSERT would collide with"
);
check(
  "a row holding no URL is not matched by one",
  matchPendingRequest(askedAs, queued[0].sourceUrl, [
    { id: "no-url", title: "Something else", sourceUrl: null },
  ]) === null
);
check(
  "with no URL supplied the title is all there is",
  matchPendingRequest(askedAs, null, queued) === null,
  "the queued row's title differs, and nothing else was offered to compare"
);


// ---------------------------------------------------------------------------
console.log("\nA sibling chapter is not the document you asked about");
// ---------------------------------------------------------------------------
// Measured on the deployed tool: queried by Chapter 3's run id while that run
// was on step 0 of 9, `documents` held Chapter 6's row with `verdict:
// "complete"` and `because: "46 chunks and 23 figures are indexed"`.
//
// One correction to the report this was written from, which does not change
// the conclusion: it put the overlap at 5 of 8 tokens (0.63). `titleTokens`
// strips the year and the single-digit chapter number, so the real figure is
// 4 of 6 — 0.67, further over the threshold, not nearer it. The tokens that
// separate the two chapters are `electricity` and `networks`, and neither is
// in the sibling's name.
const ch3 = "State of the energy market 2025 - Chapter 3 - Electricity networks";
const ch3File = `${ch3}.pdf`;
const ch6File =
  "State of the energy market 2025 - Chapter 6 - Retail energy markets and energy consumers.pdf";

// The state at the moment of the measurement: Chapter 6 is indexed, Chapter 3
// is still parsing and has no `uploads` row at all.
const midParse = matchStatusDocuments([{ name: ch6File, sourceUrl: null }], [ch3], [], []);
check(
  "a sibling chapter never counts as the document asked about",
  midParse.certain.length === 0,
  "nothing exact pointed at it, so there is nothing to report a verdict on"
);
check(
  "it is still named, as something else",
  midParse.similar.length === 1 &&
    midParse.similar[0].name === ch6File &&
    midParse.similar[0].resembles === ch3,
  "the file name is the string a caller would re-query exactly"
);
check(
  "and the overlap that caused it is over the threshold, as measured",
  midParse.similar[0].coverage > 0.6,
  `coverage ${midParse.similar[0].coverage.toFixed(2)} — raising the threshold is not the fix`
);

// Each exact route on its own, since any one of them settles it.
const indexedRows = [
  { name: ch6File, sourceUrl: null },
  { name: ch3File, sourceUrl: "https://www.aer.gov.au/system/files/ch3.pdf" },
];
const byRun = matchStatusDocuments(indexedRows, [ch3], [ch3File], []);
check(
  "the run's own file name identifies the document",
  byRun.certain.length === 1 && byRun.certain[0].name === ch3File && byRun.certain[0].via === "run"
);
const byUrl = matchStatusDocuments(
  indexedRows,
  ["nothing like it"],
  [],
  ["www.aer.gov.au/system/files/ch3.pdf"]
);
check(
  "so does the source URL, with no title or run to go on",
  byUrl.certain.length === 1 && byUrl.certain[0].name === ch3File && byUrl.certain[0].via === "url"
);
const byName = matchStatusDocuments(indexedRows, [ch3File], [], []);
check(
  "so does the file name quoted exactly",
  byName.certain.some((c) => c.name === ch3File && c.via === "name")
);

// The load-bearing one: the sibling scores higher than nothing and the real
// document is reached only by the run, so a matcher that merged the two lists
// would put the sibling beside it under a verdict again.
const both = matchStatusDocuments(indexedRows, [ch3], [ch3File], []);
check(
  "an exact match and a near match do not end up in the same list",
  both.certain.length === 1 &&
    both.certain[0].name === ch3File &&
    both.similar.length === 1 &&
    both.similar[0].name === ch6File,
  "the near match is reported, and reported as a different document"
);
check(
  "a document identified exactly is never also listed as a near match",
  !both.similar.some((s) => both.certain.some((c) => c.name === s.name)),
  "its own title covers itself completely, so it would otherwise appear twice"
);

// Precedence only decides which evidence is *reported*; all three are exact.
const viaAll = matchStatusDocuments(
  [{ name: ch3File, sourceUrl: "https://www.aer.gov.au/system/files/ch3.pdf" }],
  [ch3File],
  [ch3File],
  ["www.aer.gov.au/system/files/ch3.pdf"]
);
check(
  "with all three available the URL is the one reported",
  viaAll.certain.length === 1 && viaAll.certain[0].via === "url",
  "it names the exact file; the other two agree with it here"
);

check(
  "nothing indexed means nothing claimed either way",
  matchStatusDocuments([], [ch3], [ch3File], ["www.aer.gov.au/x.pdf"]).certain.length === 0 &&
    matchStatusDocuments([], [ch3], [], []).similar.length === 0
);

// ---------------------------------------------------------------------------
// 10. How long has the *current* attempt been running
// ---------------------------------------------------------------------------
console.log("\nThe attempt clock says which clock it is");

// Fixed "now" so elapsed figures are arithmetic rather than wall time.
// 800_000 ms after the wedged parse's own startedAt below: the runtime killed
// that step at exactly its budget, which is the arithmetic worth pinning.
const now = Date.parse("2026-12-16T23:11:12.779Z");
const at = (iso) => Date.parse(iso);

// The measured wedge: createMarkdown on attempt 2, with the step's own start
// still reading the moment attempt 1 began. 800s is the step budget.
const wedged = attemptTiming(
  {
    status: "running",
    attempt: 2,
    startedAt: "2026-12-16T22:57:52.779Z",
    updatedAt: null,
    retryAfter: null,
  },
  now
);
check(
  "with nothing but the step's own start, a retried step says so",
  wedged.attemptStartedFrom === "step" && wedged.spansAttempts === true,
  "attempt 2 and startedAt unmoved is the whole step, not this attempt"
);
check(
  "and the elapsed figure it gives is the step's, which is the longer one",
  wedged.attemptElapsedMs === 800_000,
  "the whole step against a 12s attempt: over-estimating is how a guard acts early"
);

// The same step with the retry the runtime scheduled recorded against it.
const retried = attemptTiming(
  {
    status: "running",
    attempt: 2,
    startedAt: "2026-12-16T22:57:52.779Z",
    updatedAt: null,
    retryAfter: "2026-12-16T23:11:00.000Z",
  },
  now
);
check(
  "a recorded retry is this attempt's own start and is reported as such",
  retried.attemptStartedFrom === "retry" && retried.spansAttempts === false,
  "it is the later lower bound, and it is attempt-scoped"
);
check(
  "so the elapsed figure drops to the current attempt",
  retried.attemptElapsedMs === now - at("2026-12-16T23:11:00.000Z") &&
    retried.attemptElapsedMs < 13_000,
  "13s into attempt 2, against 800s since the step began"
);

// A running step whose last write is the one that started this attempt.
const written = attemptTiming(
  {
    status: "running",
    attempt: 3,
    startedAt: "2026-12-16T22:00:00.000Z",
    updatedAt: "2026-12-16T23:10:12.000Z",
    retryAfter: "2026-12-16T23:05:00.000Z",
  },
  now
);
check(
  "the latest usable bound wins, whichever field it is on",
  written.attemptStartedFrom === "write" &&
    written.attemptElapsedMs === now - at("2026-12-16T23:10:12.000Z"),
  "the write that started the attempt is later than the retry that scheduled it"
);

// The same record once the step has finished. `updatedAt` is then the finish,
// so consulting it would report the attempt as starting when it ended.
const finished = attemptTiming(
  {
    status: "completed",
    attempt: 3,
    startedAt: "2026-12-16T22:00:00.000Z",
    updatedAt: "2026-12-16T23:10:12.000Z",
    retryAfter: "2026-12-16T23:05:00.000Z",
  },
  now
);
check(
  "a finished step never takes its start from the write that finished it",
  finished.attemptStartedFrom === "retry" &&
    finished.attemptStartedAt === "2026-12-16T23:05:00.000Z",
  "updatedAt on a completed step is the completion"
);
check(
  "and a step that is not running reports no elapsed time at all",
  finished.attemptElapsedMs === null,
  "elapsed means elapsed so far; a finished step has a completedAt instead"
);

// First attempt: a retryAfter on it is the retry that has not happened.
const first = attemptTiming(
  {
    status: "running",
    attempt: 1,
    startedAt: "2026-12-16T23:10:00.000Z",
    updatedAt: null,
    retryAfter: "2026-12-16T23:20:00.000Z",
  },
  now
);
check(
  "on the first attempt the step's start is the attempt's start",
  first.attemptStartedFrom === "step" && first.spansAttempts === false,
  "nothing is being over-estimated when there has only been one try"
);
check(
  "and a scheduled retry in the future is never read as a start",
  first.attemptElapsedMs === now - at("2026-12-16T23:10:00.000Z"),
  "reading it would have put the attempt's start 9 minutes from now"
);

check(
  "a step with no timestamps reports null rather than zero",
  (() => {
    const none = attemptTiming(
      { status: "pending", attempt: 1, startedAt: null, updatedAt: null, retryAfter: null },
      now
    );
    return (
      none.attemptStartedAt === null &&
      none.attemptStartedFrom === null &&
      none.attemptElapsedMs === null &&
      none.spansAttempts === false
    );
  })(),
  "zero elapsed would read as a step that has only just begun"
);

check(
  "an unparseable timestamp is ignored, not propagated as NaN",
  (() => {
    const bad = attemptTiming(
      { status: "running", attempt: 2, startedAt: "not a date", updatedAt: null, retryAfter: null },
      now
    );
    return bad.attemptStartedAt === null && bad.attemptElapsedMs === null;
  })(),
  "NaN compares false against every budget, which would refuse everything silently"
);

// ---------------------------------------------------------------------------
// A step past the budget was killed, whatever the journal says
// ---------------------------------------------------------------------------
// Measured: four parses the runtime had already killed, every one still
// reporting `status: "running"` with an elapsed figure well past 800s. A killed
// function does not get to write that it stopped, so the row never learns. The
// elapsed figure is the evidence, and the only reading of it that is safe is an
// attempt-scoped one.

console.log("\nA step past the step budget is reported as killed");

const killed = attemptTiming(
  {
    status: "running",
    attempt: 1,
    startedAt: new Date(now - 864_804).toISOString(),
    updatedAt: null,
    retryAfter: null,
  },
  now
);
check(
  "a first attempt running past the budget is called killed",
  killed.pastStepBudget === true && killed.spansAttempts === false,
  "864s on attempt 1 is this attempt's own clock, and nothing runs past 800s"
);

check(
  "and a step inside the budget is not",
  attemptTiming(
    {
      status: "running",
      attempt: 1,
      startedAt: new Date(now - 593_000).toISOString(),
      updatedAt: null,
      retryAfter: null,
    },
    now
  ).pastStepBudget === false,
  "the Transmission Efficiency Test parse took 593s and completed"
);

// The assertion this field exists for. `wedged` is attempt 2 with only the
// step's own start, so its elapsed figure covers every attempt and over-states
// the one in flight — a step on attempt 5 passed 800s during attempt 1 and may
// have started attempt 5 a second ago. Reading that as grounds to call it dead
// is the exact error `spansAttempts` was added to prevent.
check(
  "an elapsed figure that spans attempts never calls a step killed",
  wedged.attemptElapsedMs >= STEP_BUDGET_MS && wedged.pastStepBudget === false,
  "an over-estimate must not be read as evidence that this attempt is dead"
);

check(
  "a step that reported its own end is not judged on the clock",
  finished.pastStepBudget === false && first.pastStepBudget === false,
  "a completed step has no elapsed figure, and a live first attempt is inside the budget"
);

check(
  "the budget is the platform's, and is stated rather than assumed",
  STEP_BUDGET_MS === 800_000,
  "it is the step function's maxDuration, which INFERENCE_TIMEOUT_MS is sized against"
);

console.log(
  failed
    ? "\nSome auto-ingest gate checks FAILED."
    : "\nAll auto-ingest gate checks passed."
);
process.exit(failed ? 1 : 0);
