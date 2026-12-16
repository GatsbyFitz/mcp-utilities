// Shared vocabulary for the document request queue: the MCP tool that creates
// a request, the route that lists and resolves one, and the page that renders
// the queue.

export const REQUEST_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "failed",
] as const;

export type DocumentRequestStatus = (typeof REQUEST_STATUSES)[number];

export interface DocumentRequest {
  id: string;
  title: string;
  reason: string | null;
  sourceUrl: string | null;
  requestedBy: string | null;
  status: DocumentRequestStatus;
  statusDetail: string | null;
  runId: string | null;
  requestedAt: string;
  resolvedAt: string | null;
}

/** Matches `uploads` name comparison so a request can be checked against it. */
export function normalizeTitle(title: string): string {
  return title.trim().toLowerCase();
}

/**
 * `/mcp` is public, so `request_document` is an unauthenticated write. These
 * bound what one call can put in the table; the queue cap in the tool bounds
 * how many rows can accumulate.
 */
export const MAX_TITLE_LENGTH = 300;
export const MAX_REASON_LENGTH = 1000;
export const MAX_URL_LENGTH = 2000;
/** Refuse new requests past this many pending, rather than grow without limit. */
export const MAX_PENDING_REQUESTS = 200;

// ---------------------------------------------------------------------------
// The "not provisioned yet" case
// ---------------------------------------------------------------------------
// `document_requests` is created by hand, like `uploads` and the Neo4j
// `entity_names` index — see .claude/conventions/data-stores.md. Until someone
// runs the DDL, every read and write fails, and the failure surfaces at the far
// end of the system: inside an MCP tool call, where the cause is anything but
// obvious. Both the route and the tool have to recognise it and say the same
// thing, so the test and the wording live here rather than in either of them.

/** The Postgres error raised when the table has never been created. */
export function isMissingTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /relation .*document_requests.* does not exist/i.test(message);
}

/**
 * The unique index on pending titles firing.
 *
 * The tool checks for an existing pending request before inserting, but two
 * clients asking for the same document at once both pass that check and the
 * database settles it. The loser must be told it is already queued — not shown
 * a constraint name from a public endpoint.
 */
export function isDuplicatePendingRequest(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /duplicate key value/i.test(message) && /document_requests_pending_title_idx/i.test(message);
}

/** Names the file to run. Keep it a path someone can act on directly. */
export const MISSING_TABLE_MESSAGE =
  "The document_requests table does not exist yet — run db/document_requests.sql against the database.";

// ---------------------------------------------------------------------------
// Is this document already indexed?
// ---------------------------------------------------------------------------
// The hard case is that a request carries a *prose title* ("B2B Procedure:
// Technical Delivery Specification") while the knowledge base stores a *file
// name* ("B2B-Procedure-Technical-Delivery-Spec-v3.2.pdf"). A substring match
// between those two never fires — punctuation, hyphens, abbreviations and a
// version suffix all differ — so comparing them needs tokens, not `LIKE`.

/** Version-ish tokens, dropped so "v3" or "v32" never carries a match. */
const VERSION_TOKEN = /^v?\d+(\.\d+)*$/;

/** Too common in this corpus to be evidence of anything. */
const STOP_TOKENS = new Set(["the", "and", "for", "of", "a", "an", "to", "procedure", "document", "full", "final", "draft"]);

/**
 * Comparable tokens from a title or a file name: extension removed, anything
 * non-alphanumeric treated as a separator, versions and filler dropped.
 */
export function titleTokens(value: string): string[] {
  return value
    .replace(/\.(pdf|docx?|txt|md)$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((t) => t.length > 1 && !VERSION_TOKEN.test(t) && !STOP_TOKENS.has(t));
}

export interface IndexedMatch {
  name: string;
  /** Share of the requested title's tokens present in this document's name. */
  coverage: number;
}

/**
 * Indexed documents that plausibly *are* the requested one, best first.
 *
 * Scored by how much of the request the document's name accounts for, not by
 * similarity in both directions: a file name carries extra tokens (version,
 * publisher, "full") that the request has no reason to include, and penalising
 * those would hide real matches.
 */
export function matchIndexedDocuments(
  title: string,
  names: string[],
  threshold = 0.6
): IndexedMatch[] {
  const wanted = titleTokens(title);
  if (wanted.length === 0) return [];

  return names
    .map((name) => {
      const have = new Set(titleTokens(name));
      const hits = wanted.filter((t) => have.has(t)).length;
      return { name, coverage: hits / wanted.length };
    })
    .filter((m) => m.coverage >= threshold)
    .sort((a, b) => b.coverage - a.coverage);
}

// ---------------------------------------------------------------------------
// Has this URL already been ingested?
// ---------------------------------------------------------------------------
// `matchIndexedDocuments` above answers "is there a document that *might* be
// this one", which is the right question for a human reading a review queue
// and the wrong one for an unattended fetch: 60% token overlap is a prompt to
// look, not a decision. When a URL is supplied there is an exact question
// available instead — have we already fetched *this file*? — and
// `uploads.source_url` is what makes it answerable (db/uploads_source_url.sql).

/**
 * The identity half of a URL: host and path, without the query, the fragment,
 * the scheme or a trailing slash.
 *
 * The scheme is dropped because a document is the same document over http and
 * https. The query is dropped because a publisher's link carries tracking and
 * cache-busting parameters that change between the page a model read and the
 * page a person copied, while the path is what names the file. That cuts both
 * ways and is the known limitation: a host that serves documents from
 * `?id=1234` has one path for every file, and two different documents would
 * compare equal. No such host is on the auto-ingest allowlist, and the guard
 * fails towards "already have it" — a refusal a caller can see and argue with,
 * rather than a silent second copy under a second name.
 *
 * Returns null for anything that will not parse, so a caller treats an
 * unusable URL as "no answer" rather than matching it against other garbage.
 */
export function normalizeSourceUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  // Host is case-insensitive; the path is not, on plenty of servers, so it is
  // left exactly as written.
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.hostname.toLowerCase()}${path}`;
}

/** The indexed document already fetched from this URL, if there is one. */
export function matchIngestedUrl(
  url: string,
  rows: readonly { name: string; sourceUrl: string | null }[]
): string | null {
  const wanted = normalizeSourceUrl(url);
  if (!wanted) return null;
  const hit = rows.find(
    (row) => row.sourceUrl !== null && normalizeSourceUrl(row.sourceUrl) === wanted
  );
  return hit?.name ?? null;
}

// ---------------------------------------------------------------------------
// Refusing needs certainty; suggesting does not
// ---------------------------------------------------------------------------
// `matchIndexedDocuments` is the suggestion, and `request_document` used to
// treat it as the decision: any indexed name accounting for 60% of the
// requested title's tokens ended the call with `already-indexed` and no row
// written. Measured against the deployed corpus, that refused a document the
// corpus did not hold, over the same URL both times:
//
//   "AER Reliability Compliance Procedures and Guidelines"
//     -> refused; closest was "AER - Procedures and Guidelines final decision
//        - ... gas pipelines - 17 December 2024.pdf" at 0.8
//   "Reliability Compliance Procedures and Guidelines (National Electricity
//    Rules)"
//     -> ingested; 9/9, 31 chunks, searchable
//
// Of [aer, reliability, compliance, procedures, guidelines] four tokens
// matched and one did not: `reliability`, the only token that identifies the
// document. The AER titles its instruments from a template, so a coverage
// score reads a whole family as one document — and the 0.8 match was against a
// file ingested seven minutes earlier, so adding a document to this corpus
// made its siblings harder to add.
//
// The refusal's own advice compounded it. "Call again with a title that
// distinguishes it" works only because extra tokens raise the denominator, so
// it rewards padding a title while the tool's description demands the full
// official title and nothing else. A caller obeying the description was
// refused; one padding got through.
//
// So the bar for refusing is certainty, and there are two kinds of it here. A
// URL matching `uploads.source_url` names *this file* — the exact question,
// and the reason that check now runs first rather than after the token score,
// which is the ordering bug underneath the measurement above. Failing that, a
// name accounting for *every* token of the request says the request names
// nothing that document does not; one short of that is a sibling. The residual
// limit is version tokens, which `titleTokens` strips, so a version 6 asked
// for without its number still reads as the indexed version 5 — which is what
// the URL check is for, and what a supplied URL settles.
//
// Anything less is advisory, returned with the response rather than acted on,
// and the call carries on to the ordinary path. A refusal leaves nothing
// behind, so the gap it creates is invisible: no row, nothing in the review
// queue, no record that a document was wanted and turned away.

export type IndexedDecision =
  /** The corpus already holds this document. `via` is what settled it. */
  | { kind: "same-document"; name: string; via: "url" | "title" }
  /** Nothing conclusive. `matches` is advisory, and may be empty. */
  | { kind: "maybe"; matches: IndexedMatch[] };

/**
 * Whether the corpus already holds the requested document, deciding on the
 * exact evidence before the fuzzy evidence.
 *
 * Pure so the precedence is checkable offline: a URL already ingested answers
 * before any token score is computed, which is the property that broke.
 */
export function indexedDocumentDecision(
  title: string,
  url: string | null,
  rows: readonly { name: string; sourceUrl: string | null }[]
): IndexedDecision {
  const ingestedAs = url ? matchIngestedUrl(url, rows) : null;
  if (ingestedAs) return { kind: "same-document", name: ingestedAs, via: "url" };

  const matches = matchIndexedDocuments(
    title,
    rows.map((row) => row.name)
  ).slice(0, 3);
  const certain = matches.find((match) => match.coverage >= 1);
  if (certain) return { kind: "same-document", name: certain.name, via: "title" };

  return { kind: "maybe", matches };
}

// ---------------------------------------------------------------------------
// The queue's identity is the title too, and one leading "AER " makes two rows
// ---------------------------------------------------------------------------
// Measured on the deployed queue:
//
//   552a045c  "Network Exemptions Guideline (Version 7) - August 2025"
//             pending, no run, requested 2026-09-16
//   b5d354c0  "AER Network Exemptions Guideline (Version 7) - August 2025"
//             approved, ingesting, requested 2026-12-16
//
// One `source_url`, character for character. The pending-duplicate guard is
// the unique index `document_requests_pending_title_idx`, which is on
// LOWER(TRIM(title)) — so the unattended path fetched a document a person had
// queued three months earlier and left their row sitting `pending`: a review
// queue holding a request for something already being ingested, with no link
// between the two.
//
// This is the mirror of the refusal above. That one turned a document away
// because two prose titles looked alike; this one admitted a second copy
// because two prose titles looked different. Both decided identity on prose
// with an exact URL in hand.
//
// Title first, because the unique index is on the title and a row matched that
// way is the row an INSERT would collide with. The URL is the second pass, and
// a row it finds carries the same document by construction, so
// `pendingDuplicateAction` resolves it rather than refusing — which is what
// attaches that three-month-old row to the run instead of orphaning it.

/** The pending request this one is already in the queue as, if any. */
export function matchPendingRequest<T extends { title: string; sourceUrl: string | null }>(
  title: string,
  url: string | null,
  rows: readonly T[]
): T | null {
  const key = normalizeTitle(title);
  const byTitle = rows.find((row) => normalizeTitle(row.title) === key);
  if (byTitle) return byTitle;

  const wanted = url ? normalizeSourceUrl(url) : null;
  if (!wanted) return null;
  return (
    rows.find(
      (row) => row.sourceUrl !== null && normalizeSourceUrl(row.sourceUrl) === wanted
    ) ?? null
  );
}

// ---------------------------------------------------------------------------
// Which indexed document is the one being asked about
// ---------------------------------------------------------------------------
// `ingestion_status` answers "did *my* document land", and it was answering it
// with a sibling's row. Measured on the deployed tool, queried by run id
// `wrun_01MA0H71THJG80DNQC8WKJDY3W` — State of the energy market 2025,
// Chapter 3 — and reproduced byte-identically on two polls 90 seconds apart:
//
//   runs[0]:   0/9, "Converting to Markdown", running, error null
//   documents: [{ fileName: "State of the energy market 2025 - Chapter 6 -
//                            Retail energy markets and energy consumers.pdf",
//                 chunks: 46, figures: 23,
//                 verdict: "complete",
//                 because: "46 chunks and 23 figures are indexed" }]
//
// Chapter 3 had produced nothing — it was still in its first step. Chapter 6
// is a different document that landed seven minutes earlier. The run resolves
// to its request title, the title went to `matchIndexedDocuments`, and of
// `[state, energy, market, 2025, chapter, 3, electricity, networks]` the
// sibling's file name covers five: 0.63, over the 0.6 threshold.
//
// This is the same error as `indexedDocumentDecision`'s, reaching a second
// caller, and it is the dangerous direction: a caller polling Chapter 3 reads
// *complete, 46 chunks, 23 figures* and stops. The `runs` array beside it
// saying 0/9 is the part a model weighs least against an explicit verdict.
// It also gets worse as the corpus improves — it needs a sibling to collide
// with, and this corpus is published in chapters by habit (the `State of the
// energy market` set, `participant-build-pack-5`/`-6`, two versions of the
// metering installation exemption guideline).
//
// Raising the threshold does not fix it. 0.63 is below 0.7, but a two-token
// difference in a longer title lands above, and a threshold tuned against
// tonight's corpus is tuned against a moving target. What fixes it is the
// distinction `indexedDocumentDecision` already draws: there are three *exact*
// kinds of evidence that a name is this document — the caller named the file,
// the run reported it, or the URL matches — and token overlap is none of them.
//
// So overlap is kept, because it is what carries the title query shape at all
// (`normalizeName` is trim-and-lowercase, so the official title never equals
// the file name), but it is reported separately and **carries no verdict**. A
// verdict is an answer to "did my document land", and a document that merely
// resembles the query cannot answer it. Naming the file is still useful —
// that is the string to re-query exactly.

/** How a name was settled as the document in question. All three are exact. */
export type DocumentMatchVia = "url" | "run" | "name";

export interface StatusDocumentMatches {
  /** Names that *are* the document, with what settled each. */
  certain: { name: string; via: DocumentMatchVia }[];
  /**
   * Names that only resemble something asked about. Never the answer, and
   * deliberately carries the term it resembled so a caller can see why.
   */
  similar: { name: string; coverage: number; resembles: string }[];
}

/**
 * Split the indexed names into the document being asked about and the ones
 * that merely look like it.
 *
 * `terms` is the query plus the title of every request that matched it;
 * `runNames` is what completed runs reported; `wantedUrls` is the normalised
 * `source_url` of those requests. Precedence among the exact three only
 * decides which is *reported*, since any of them settles it on its own.
 */
export function matchStatusDocuments(
  rows: readonly { name: string; sourceUrl: string | null }[],
  terms: readonly string[],
  runNames: readonly string[],
  wantedUrls: readonly string[]
): StatusDocumentMatches {
  const names = rows.map((row) => row.name);
  const certain = new Map<string, DocumentMatchVia>();
  const keep = (name: string, via: DocumentMatchVia) => {
    if (!certain.has(name)) certain.set(name, via);
  };

  const wanted = new Set(wantedUrls);
  if (wanted.size > 0) {
    for (const row of rows) {
      const indexed = row.sourceUrl ? normalizeSourceUrl(row.sourceUrl) : null;
      if (indexed && wanted.has(indexed)) keep(row.name, "url");
    }
  }

  // `normalizeTitle` is the same trim-and-lowercase `normalizeName` applies to
  // a file name, which is what keeps the two sides comparable without this
  // file importing the upload vocabulary.
  const exact = (value: string): string | undefined =>
    names.find((name) => normalizeTitle(name) === normalizeTitle(value));

  for (const named of runNames) {
    const hit = exact(named);
    if (hit) keep(hit, "run");
  }
  for (const term of terms) {
    const hit = exact(term);
    if (hit) keep(hit, "name");
  }

  // Best coverage wins where two terms both reach a name, so the reported
  // score is the strongest reason it is on the list rather than the last one.
  const similar = new Map<string, { name: string; coverage: number; resembles: string }>();
  for (const term of terms) {
    for (const match of matchIndexedDocuments(term, names).slice(0, 3)) {
      if (certain.has(match.name)) continue;
      const held = similar.get(match.name);
      if (held && held.coverage >= match.coverage) continue;
      similar.set(match.name, { name: match.name, coverage: match.coverage, resembles: term });
    }
  }

  return {
    certain: [...certain].map(([name, via]) => ({ name, via })),
    similar: [...similar.values()].sort((a, b) => b.coverage - a.coverage),
  };
}

/**
 * The `source_url` column being absent, as opposed to the table being absent.
 *
 * Separate from `isMissingTable` because the consequences differ: no table
 * means no queue at all, while no column means the queue works and only the
 * exact re-ingest check is unavailable. The second must degrade to the
 * file-name clash check rather than refuse the request.
 */
export function isMissingSourceUrlColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /column .*source_url.* does not exist/i.test(message);
}

/** Names the file to run. Keep it a path someone can act on directly. */
export const MISSING_SOURCE_URL_MESSAGE =
  "The uploads.source_url column does not exist yet — run db/uploads_source_url.sql against the database.";

// ---------------------------------------------------------------------------
// What an unattended ingest may do to a request a human is still holding
// ---------------------------------------------------------------------------
// `request_document` with `autoIngest` can arrive at a title that already has a
// pending row. The first version let it through and resolved that row:
// `status = 'approved'`, `resolved_at = NOW()`, `status_detail = NULL` and
// `source_url` rewritten to the caller's URL. So a model could mark a human's
// review item as approved, and repoint it at a *different* document, with
// nothing recording that it had ever pointed somewhere else — the failure this
// repository cares about most, wrong under a correct-looking label.
//
// The URL is what separates the three cases, and only the third is destructive:
//
//   "resolve" — the pending row names the same URL. The human asked for this
//               exact document and it is now being ingested, so resolving the
//               row is the true statement. Nothing is overwritten.
//   "fill"    — the pending row names no URL at all (a request by title). Null
//               held no information, so recording where the document came from
//               adds provenance rather than replacing any.
//   "refuse"  — the pending row names a different URL. Two documents are in
//               play under one title. Leave the row exactly as it is; the
//               queue is where a human decides which one was meant.
//
// Pure, and separated from the tool body on purpose: the control flow in
// `request-document.ts` is unreachable from an offline check, and this decision
// is the part of it worth pinning.
export type PendingDuplicateAction = "resolve" | "fill" | "refuse";

export function pendingDuplicateAction(
  existingUrl: string | null,
  incomingUrl: string
): PendingDuplicateAction {
  if (existingUrl === null || existingUrl.trim() === "") return "fill";

  const existing = normalizeSourceUrl(existingUrl);
  const incoming = normalizeSourceUrl(incomingUrl);

  // An unparseable stored URL is not a match and must not be treated as an
  // empty one: it is a string someone wrote down, and overwriting it would
  // destroy the only record of what they asked for.
  if (existing === null || incoming === null) return "refuse";

  return existing === incoming ? "resolve" : "refuse";
}
