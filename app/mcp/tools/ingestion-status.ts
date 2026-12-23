import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { sql } from "@/lib/db";
import {
  isMissingSourceUrlColumn,
  isMissingTable,
  matchIndexedDocuments,
  matchStatusDocuments,
  MAX_TITLE_LENGTH,
  MISSING_SOURCE_URL_MESSAGE,
  MISSING_TABLE_MESSAGE,
  normalizeSourceUrl,
  normalizeTitle,
  type DocumentMatchVia,
  type DocumentRequestStatus,
} from "@/lib/documentRequests";
import {
  isMissingIngestionRunsTable,
  MISSING_INGESTION_RUNS_MESSAGE,
} from "@/lib/ingestionRuns";
import { countsByDocument } from "@/lib/figureCounts";
import { readRunProgress } from "@/lib/runProgress";
import {
  ingestionVerdict,
  markedPagesFor,
  STEP_BUDGET_MS,
  type IngestRunProgress,
  type IngestStepProgress,
  type IngestionVerdict,
} from "@/lib/ingestSteps";
import { normalizeName } from "@/lib/upload";

/**
 * `ingestion_status` answers "did the thing I asked for actually arrive?".
 *
 * It exists because that question had no answer from outside the deployment.
 * Two approved `request_document` rows produced no document and no visible
 * error: the approval route catches its `DocumentFetchError`, writes the
 * message to `status_detail`, and — until the log line added alongside this
 * tool — logged nothing, so "the route was never hit", "the fetch failed" and
 * "it is still running" were indistinguishable. A caller that cannot tell those
 * apart either gives up on a document that merely needs a different URL, or
 * waits forever for one that failed in the first second.
 *
 * Three sources, because each knows something the others cannot:
 *
 *   - `document_requests` — what was asked for, whether a human approved it,
 *     and `status_detail`, which is where a fetch failure is already recorded.
 *   - the workflow runtime, through `readRunProgress` — which step a run is on
 *     and which one failed. Nothing about steps is persisted, so a run the
 *     runtime has forgotten reports `unknown` rather than failed.
 *   - `uploads` plus the vector index — whether anything is actually
 *     searchable. This is the only one that answers the real question; see
 *     `ingestionVerdict` for why a completed workflow does not.
 *
 * Read-only and unauthenticated, like every other tool on `/mcp`. It returns
 * titles, file names, blob URLs and statuses — all of it either model-supplied
 * in the first place or already returned by `search_docs` — and deliberately
 * no row counts for other documents, no connection details and no raw driver
 * errors beyond the `status_detail` a human approver would see.
 */

/** Postgres surfaces a malformed id by type, not by returning no rows. */
const ID_SHAPE = /^[0-9a-f-]{6,36}$/i;

/**
 * A workflow run id as the runtime issues it. Separate from `ID_SHAPE`, which
 * is a `document_requests.id` (a uuid prefix) and does not match a `wrun_…`
 * at all — so a caller quoting the run id the tool's own description asks for
 * used to reach the runtime only if some request row happened to carry it.
 */
const RUN_ID_SHAPE = /^wrun_[0-9a-z]+$/i;

interface RequestRow {
  id: string;
  title: string;
  source_url: string | null;
  status: DocumentRequestStatus;
  status_detail: string | null;
  run_id: string | null;
  requested_at: string | Date;
  resolved_at: string | Date | null;
}

interface UploadRow {
  name: string;
  chunks: string | number;
  uploaded_at: string | Date;
  blob_url: string | null;
  /**
   * Optional because the column ships as db/uploads_source_url.sql and may not
   * have been run — the query below asks for it inside a try/catch and falls
   * back to the four columns that have always existed.
   */
  source_url?: string | null;
}

interface RequestReport {
  requestId: string;
  title: string;
  sourceUrl: string | null;
  status: DocumentRequestStatus;
  statusDetail: string | null;
  runId: string | null;
  requestedAt: string;
  resolvedAt: string | null;
}

interface DocumentReport {
  fileName: string;
  chunks: number;
  figures: number;
  processes: number;
  uploadedAt: string;
  blobUrl: string | null;
  /** Where the server fetched it, for an auto-ingest. Null for a browser upload. */
  sourceUrl: string | null;
  /** Which exact evidence settled that this row is the document asked about. */
  matchedOn: DocumentMatchVia;
  verdict: IngestionVerdict;
  because: string;
}

/**
 * A document whose name merely resembles the query.
 *
 * Deliberately has no `verdict` and no `because`: those answer "did my
 * document land", and this is not that document. See `matchStatusDocuments`
 * for the sibling chapter that was reported as `complete` for a run still on
 * its first step.
 */
interface SimilarDocument {
  fileName: string;
  chunks: number;
  figures: number;
  uploadedAt: string;
  blobUrl: string | null;
  /** Share of `resembles` accounted for by this name. Never a decision. */
  coverage: number;
  resembles: string;
}

const iso = (value: string | Date | null): string | null =>
  value === null ? null : new Date(value).toISOString();

export function registerIngestionStatusTool(server: McpServer) {
  server.registerTool(
    "ingestion_status",
    {
      title: "Check ingestion status",
      description:
        "Report what happened to a document that was requested or is being ingested. " +
        "Takes a document title, a file name, a request id from request_document, or a " +
        "workflow run id, and returns the request's status and any failure detail, the " +
        "per-step progress of its ingestion run, and whether the document is actually " +
        "searchable yet — a row in uploads with chunks indexed, which is a different " +
        "question from whether the workflow finished. Use this after request_document " +
        "returns 'queued' or 'ingesting' to find out whether the document arrived, and " +
        "before asking for the same document a second time. Not a search tool: it reports " +
        "on ingestion, and never returns document text — use search_docs for content and " +
        "search_graph for relationships.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .max(MAX_TITLE_LENGTH)
          .describe(
            "A document title, an indexed file name, a request id returned by " +
              "request_document, or a workflow run id. A short id prefix is enough."
          ),
      },
    },
    async ({ query }) => {
      const trimmed = query.trim();
      if (!trimmed) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "A title, file name, request id or run id is required." }],
        };
      }

      try {
        const requests = await findRequests(trimmed);

        // Every name in `uploads` — ~60 rows, and the fuzzy title match needs
        // all of them. The figure and process counts come from one pass over
        // the vector index rather than from a stored count; see lib/figureCounts.
        const [uploadRows, counts] = await Promise.all([
          // `source_url` is asked for and degraded rather than assumed: it is
          // the one column here created by hand (db/uploads_source_url.sql),
          // and it was previously declared on `UploadRow` but never selected —
          // so provenance read as absent on every document whether the
          // migration had run or not.
          sql`SELECT name, chunks, uploaded_at, blob_url, source_url FROM uploads`.catch(
            (error: unknown) => {
              if (!isMissingSourceUrlColumn(error)) throw error;
              console.warn(`[ingestion_status] ${MISSING_SOURCE_URL_MESSAGE}`);
              return sql`SELECT name, chunks, uploaded_at, blob_url FROM uploads`;
            }
          ),
          countsByDocument().catch((error) => {
            // A failed index scan must not cost the request's status, which is
            // the half of the answer that comes from Postgres.
            console.warn("[ingestion_status] could not count figures:", error);
            return null;
          }),
        ]);

        const uploads = uploadRows as UploadRow[];

        // Runs worth reading: the one each request started, plus the query
        // itself when it is an id and nothing else claimed it. Read before the
        // documents, because a completed run names the document it was about
        // and that name is one of the ways a document is found at all.
        const runIds = new Set(requests.map((r) => r.run_id).filter((id): id is string => !!id));
        if (RUN_ID_SHAPE.test(trimmed)) {
          runIds.add(trimmed);
        } else if (runIds.size === 0 && requests.length === 0 && ID_SHAPE.test(trimmed)) {
          runIds.add(trimmed);
        }
        const runs = (
          await Promise.all(
            [...runIds].map((runId) =>
              readRunProgress(runId).catch((error) => {
                console.warn(`[ingestion_status] could not read run ${runId}:`, error);
                return null;
              })
            )
          )
        ).filter((run): run is IngestRunProgress => run !== null);

        // Candidate document names, from three directions, because the query
        // forms the tool's own description invites are not all text:
        //
        //   1. text — the query, plus the title of every request that matched
        //      it. An approved request stores the file name it was fetched as,
        //      and the two are rarely identical.
        //   2. the run — a completed run's return value names its document.
        //      This is what a request id or a run id used to lack entirely:
        //      both returned the run, 9/9 completed, and `documents: []`,
        //      which is this tool's way of saying *not searchable*. A caller
        //      following the description's own advice therefore re-requested a
        //      document that was already indexed, and by then `recordUpload`
        //      had cleared the claim row, so nothing refused the second
        //      ingest. The AER names its files nothing like its documents, so
        //      this bit hardest on exactly the documents the tool asks for.
        //   3. the URL — `uploads.source_url` against the request's own, both
        //      through `normalizeSourceUrl`, which is the comparison
        //      `request_document` already uses to recognise a re-ingest. This
        //      survives a run the runtime has aged out; it matches nothing
        //      while db/uploads_source_url.sql is unapplied, which is the
        //      column's documented degraded state rather than a failure.
        //
        // Only those three are exact, and only they are reported as the
        // document. Token overlap still runs — it is what carries a query made
        // by title, since the official title never equals the file name — but
        // it lands in `possibleMatches` without a verdict. See
        // `matchStatusDocuments` for the sibling chapter this tool called
        // `complete` while the run asked about was on step 0 of 9.
        const wanted = [trimmed, ...requests.map((r) => r.title)];
        const { certain, similar } = matchStatusDocuments(
          uploads.map((row) => ({ name: row.name, sourceUrl: row.source_url ?? null })),
          wanted,
          runs.map((run) => run.outcome?.fileName).filter((name): name is string => !!name),
          requests
            .map((r) => (r.source_url ? normalizeSourceUrl(r.source_url) : null))
            .filter((url): url is string => url !== null)
        );

        const documents: DocumentReport[] = certain.map(({ name, via }) => {
          const row = uploads.find((u) => u.name === name)!;
          const chunks = Number(row.chunks);
          const figures = counts?.figures.get(name) ?? 0;
          // From the run that was about *this* document, never from whichever
          // run the query happened to match — see `markedPagesFor` for the two
          // contradictory verdicts the shared scalar produced for one row.
          const markedPages = markedPagesFor(name, runs);
          // A failed index scan reports zero figures for every document, which
          // reads exactly like a figure pipeline that did nothing — so it is
          // reported as unverified rather than run through the verdict at all.
          const { verdict, because } = counts
            ? ingestionVerdict({ recorded: true, chunks, figures, markedPages })
            : {
                verdict: "unverified" as const,
                because:
                  `${chunks} chunks are indexed; the figure count could not be read from the vector index, ` +
                  "so whether its figures landed is unknown",
              };
          return {
            fileName: name,
            chunks,
            figures,
            processes: counts?.processes.get(name) ?? 0,
            uploadedAt: iso(row.uploaded_at)!,
            blobUrl: row.blob_url,
            sourceUrl: row.source_url ?? null,
            matchedOn: via,
            verdict,
            because,
          };
        });

        const possibleMatches: SimilarDocument[] = similar.map(({ name, coverage, resembles }) => {
          const row = uploads.find((u) => u.name === name)!;
          return {
            fileName: name,
            chunks: Number(row.chunks),
            figures: counts?.figures.get(name) ?? 0,
            uploadedAt: iso(row.uploaded_at)!,
            blobUrl: row.blob_url,
            coverage: Math.round(coverage * 100) / 100,
            resembles,
          };
        });

        // Claimed but unfinished: a row here with no `uploads` row is an
        // ingestion that started and stopped, whether or not its run survives.
        // Looked up by run id as well as by name, because a run still in its
        // first step has produced no name to look up — which is exactly the
        // state the sibling-chapter row was filling in for.
        const inFlight = await findInFlight(
          [...certain.map((c) => c.name), ...wanted],
          [...runIds]
        );

        const reports: RequestReport[] = requests.map((row) => ({
          requestId: row.id,
          title: row.title,
          sourceUrl: row.source_url,
          status: row.status,
          statusDetail: row.status_detail,
          runId: row.run_id,
          requestedAt: iso(row.requested_at)!,
          resolvedAt: iso(row.resolved_at),
        }));

        const structuredContent = {
          query: trimmed,
          requests: reports,
          runs,
          documents,
          possibleMatches,
          inFlight,
        };

        return {
          content: [{ type: "text" as const, text: render(trimmed, structuredContent) }],
          structuredContent,
        };
      } catch (error) {
        // Both tables are created by hand, so "not provisioned" is a real state
        // and names the file to run rather than reading as a bug.
        if (isMissingTable(error)) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: MISSING_TABLE_MESSAGE }],
          };
        }
        if (isMissingIngestionRunsTable(error)) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: MISSING_INGESTION_RUNS_MESSAGE }],
          };
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error("[ingestion_status] failed:", error);
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Could not read ingestion status: ${message}` }],
        };
      }
    }
  );
}

/**
 * Requests matching the query by id, run id or title.
 *
 * Exact matches first and a fuzzy title pass only if those find nothing: a
 * caller holding an id wants that row, not the three rows whose titles happen
 * to share tokens with it. The id comparison is on `id::text` because a short
 * prefix is what gets copied out of a response, and `LIKE` on a uuid column
 * would otherwise be a type error rather than an empty result.
 */
async function findRequests(query: string): Promise<RequestRow[]> {
  const exact = (await sql`
    SELECT id, title, source_url, status, status_detail, run_id, requested_at, resolved_at
    FROM document_requests
    WHERE id::text = ${query}
       OR id::text LIKE ${query + "%"}
       OR run_id = ${query}
       OR LOWER(TRIM(title)) = ${normalizeTitle(query)}
    ORDER BY requested_at DESC
    LIMIT 5
  `) as RequestRow[];
  if (exact.length > 0) return exact;

  const recent = (await sql`
    SELECT id, title, source_url, status, status_detail, run_id, requested_at, resolved_at
    FROM document_requests
    ORDER BY requested_at DESC
    LIMIT 200
  `) as RequestRow[];

  const titles = recent.map((row) => row.title);
  const close = new Set(matchIndexedDocuments(query, titles).slice(0, 3).map((m) => m.name));
  return recent.filter((row) => close.has(row.title)).slice(0, 5);
}

/**
 * Ingestions claimed in `ingestion_runs` that have no `uploads` row yet.
 *
 * Degrades rather than failing: this table is the newest of the three and a
 * deployment without it can still answer everything else.
 */
async function findInFlight(
  names: string[],
  runIds: string[] = []
): Promise<{ fileName: string; runId: string | null; hasMarkdown: boolean; startedAt: string }[]> {
  const keys = [...new Set(names.map(normalizeName))].filter(Boolean);
  const ids = [...new Set(runIds)].filter(Boolean);
  if (keys.length === 0 && ids.length === 0) return [];

  try {
    const rows = (await sql`
      SELECT r.display_name, r.run_id, r.markdown_url, r.started_at
      FROM ingestion_runs r
      WHERE (r.name = ANY(${keys}) OR r.run_id = ANY(${ids}))
        AND NOT EXISTS (SELECT 1 FROM uploads u WHERE LOWER(TRIM(u.name)) = r.name)
      ORDER BY r.started_at DESC
    `) as {
      display_name: string;
      run_id: string | null;
      markdown_url: string | null;
      started_at: string | Date;
    }[];
    return rows.map((row) => ({
      fileName: row.display_name,
      runId: row.run_id,
      hasMarkdown: row.markdown_url !== null,
      startedAt: iso(row.started_at)!,
    }));
  } catch (error) {
    if (isMissingIngestionRunsTable(error)) {
      console.warn(`[ingestion_status] ${MISSING_INGESTION_RUNS_MESSAGE}`);
      return [];
    }
    throw error;
  }
}

/**
 * The text rendering, which is what a model actually reads.
 *
 * Deliberately leads with the verdict and states the empty case as a fact
 * about the three stores rather than as "not found" — a request id with no row
 * and a title nobody ever asked for are different situations, and the caller
 * is the only one who knows which it meant.
 */
function render(
  query: string,
  data: {
    requests: RequestReport[];
    runs: IngestRunProgress[];
    documents: DocumentReport[];
    possibleMatches: SimilarDocument[];
    inFlight: { fileName: string; runId: string | null; hasMarkdown: boolean; startedAt: string }[];
  }
): string {
  const lines: string[] = [];

  if (
    data.documents.length === 0 &&
    data.possibleMatches.length === 0 &&
    data.requests.length === 0 &&
    data.runs.length === 0 &&
    data.inFlight.length === 0
  ) {
    return (
      `Nothing matches "${query}". No request with that id or title, no run with that id, ` +
      "and no indexed document with that name. If request_document returned a request id, " +
      "quote it exactly; otherwise the document has not been requested here yet."
    );
  }

  for (const doc of data.documents) {
    lines.push(
      `${doc.fileName} — ${doc.verdict}: ${doc.because}.`,
      `  ${doc.chunks} chunks, ${doc.figures} figures, ${doc.processes} processes, ingested ${doc.uploadedAt}` +
        `\n  identified by ${matchedOnLabel(doc.matchedOn)}` +
        (doc.sourceUrl ? `\n  fetched from ${doc.sourceUrl}` : "") +
        (doc.blobUrl ? `\n  ${doc.blobUrl}` : "")
    );
  }

  // Stated as other documents, in those words, and never with a verdict. A
  // caller polling for one chapter of a series will otherwise read the next
  // chapter's chunk count as its own.
  if (data.possibleMatches.length > 0) {
    lines.push(
      data.documents.length === 0
        ? `No indexed document is "${query}". These are other documents whose names resemble it — not an answer about the one asked for, and quoting one of these file names exactly is how to ask about it:`
        : "Other documents whose names resemble the query. These are not the document above and say nothing about it:"
    );
    for (const doc of data.possibleMatches) {
      lines.push(
        `  ${doc.fileName} — a different document, ${doc.chunks} chunks, ${doc.figures} figures, ` +
          `ingested ${doc.uploadedAt} (${Math.round(doc.coverage * 100)}% of "${doc.resembles}" appears in its name)`
      );
    }
  }

  for (const req of data.requests) {
    lines.push(
      `Request ${req.requestId} — ${req.status}: "${req.title}"` +
        (req.sourceUrl ? `\n  source: ${req.sourceUrl}` : "") +
        (req.statusDetail ? `\n  detail: ${req.statusDetail}` : "") +
        `\n  requested ${req.requestedAt}` +
        (req.resolvedAt ? `, resolved ${req.resolvedAt}` : ", not yet resolved") +
        (req.status === "pending"
          ? "\n  Waiting for a human to approve it. Nothing has been fetched."
          : "")
    );
  }

  for (const run of data.runs) {
    const head =
      run.status === "unknown"
        ? `Run ${run.runId} — the workflow runtime no longer has this run, so its steps cannot be reported. The document lines above are the authority on whether it landed.`
        : `Run ${run.runId} — ${run.status}, ${run.completedCount}/${run.totalCount} steps` +
          (run.currentStepLabel ? `, now: ${run.currentStepLabel}` : "") +
          (run.failedStepLabel ? `, failed at: ${run.failedStepLabel}` : "");
    lines.push(head);
    // The step in flight, or the one that stopped the run. Its attempt clock is
    // the only thing in the response that says how long the work now happening
    // has been happening — `startedAt` on the run is the whole run, and
    // `startedAt` on the step does not move across a retry.
    const current =
      run.steps.find((step) => step.status === "running") ??
      run.steps.find((step) => step.status === "failed");
    if (current?.attemptStartedAt) {
      lines.push(
        `  ${current.label} — attempt ${current.attempt}, began ${current.attemptStartedAt}` +
          (current.attemptElapsedMs !== null
            ? ` (${Math.round(current.attemptElapsedMs / 1000)}s ago)`
            : "") +
          `\n  ${attemptClockNote(current)}` +
          (current.pastStepBudget ? `\n  ${killedNote(current)}` : "")
      );
    }
    if (run.error) lines.push(`  error: ${run.error.message}`);
    if (run.resumable) {
      lines.push("  The Markdown was saved before it stopped, so it can be retried without re-parsing the PDF.");
    }
  }

  for (const row of data.inFlight) {
    lines.push(
      `${row.fileName} — claimed for ingestion at ${row.startedAt} and has no uploads row yet` +
        (row.runId ? ` (run ${row.runId})` : "") +
        (row.hasMarkdown ? ". Its Markdown is saved." : ". No Markdown saved yet.")
    );
  }

  return lines.join("\n");
}

/**
 * What the attempt clock actually measures, in words.
 *
 * Said outright rather than left to be inferred, because the four cases differ
 * in whether the number is this attempt or every attempt, and a reader acting
 * on "it has been running 900 seconds" needs to know which. The over-estimate
 * is named as one.
 */
function attemptClockNote(step: IngestStepProgress): string {
  if (step.spansAttempts) {
    return (
      `That is the step's own start, which the runtime does not move when it retries, ` +
      `so it covers all ${step.attempt} attempts and the current one has run for less.`
    );
  }
  switch (step.attemptStartedFrom) {
    case "retry":
      return "That is when the runtime scheduled this attempt, so it is this attempt's own start.";
    case "write":
      return "That is the last write to the step record, which on a running step is this attempt's start.";
    case "step":
      return "This is the first attempt, so the step's start is this attempt's start.";
    default:
      return "The journal carries no usable timestamp for this attempt.";
  }
}

/**
 * Said in the prose as well as in `structuredContent`, because the status this
 * contradicts is in the prose too.
 *
 * The claim is deliberately about the attempt and not about the run. A step the
 * platform killed is dead with certainty — nothing runs past the budget — but
 * the runtime may still retry it, so the run itself may be perfectly alive.
 * Calling the run dead here would be the same over-reach in the other
 * direction, and the whole point is to stop this tool answering a question the
 * evidence does not reach.
 */
function killedNote(step: IngestStepProgress): string {
  const budget = Math.round(STEP_BUDGET_MS / 1000);
  return (
    `That is past the ${budget}-second step budget, so this attempt was killed and is ` +
    `no longer running — the journal says "running" because a killed function does ` +
    `not get to write that it stopped. The run either retries the step or is over; ` +
    `do not read this as work still in progress.`
  );
}

/** Plain words for the three exact kinds of evidence, for the text rendering. */
function matchedOnLabel(via: DocumentMatchVia): string {
  switch (via) {
    case "url":
      return "the source URL it was fetched from, which names this exact file";
    case "run":
      return "the ingestion run, which reported this file name on completion";
    case "name":
      return "its indexed file name, which the query gave exactly";
  }
}
