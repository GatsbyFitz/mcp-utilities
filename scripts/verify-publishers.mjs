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
 */
import {
  AUTO_INGEST_HOSTS,
  AUTO_INGEST_PUBLISHERS,
  isAutoIngestable,
  publisherForUrl,
} from "@/lib/publishers";
import { matchIngestedUrl, normalizeSourceUrl } from "@/lib/documentRequests";
import { MARKDOWN_MODEL, maxInlinePdfBytes } from "@/lib/models";
import { MAX_UPLOAD_BYTES } from "@/lib/upload";
import { ingestionVerdict } from "@/lib/ingestSteps";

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

console.log(
  failed
    ? "\nSome auto-ingest gate checks FAILED."
    : "\nAll auto-ingest gate checks passed."
);
process.exit(failed ? 1 : 0);
