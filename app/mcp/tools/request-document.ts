import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { v4 as uuidv4 } from "uuid";
import { start } from "workflow/api";
import { sql } from "@/lib/db";
import {
  indexedDocumentDecision,
  matchPendingRequest,
  isDuplicatePendingRequest,
  isMissingTable,
  isMissingSourceUrlColumn,
  MISSING_SOURCE_URL_MESSAGE,
  MISSING_TABLE_MESSAGE,
  MAX_PENDING_REQUESTS,
  MAX_REASON_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_URL_LENGTH,
  pendingDuplicateAction,
} from "@/lib/documentRequests";
import {
  AUTO_INGEST_HOSTS,
  isAutoIngestable,
  publisherForUrl,
} from "@/lib/publishers";
import {
  PDF_KIND,
  describeFetchFailure,
  downloadToBlob,
  fileNameFromUrl,
  isFetchRefusal,
} from "@/lib/fetchDocument";
import { MAX_UPLOAD_BYTES, normalizeName } from "@/lib/upload";
import { MARKDOWN_MODEL, maxInlinePdfBytes } from "@/lib/models";
import { ingestPdf } from "@/app/api/upload/workflow";
import {
  attachRun,
  beginIngestionRun,
  getIncompleteIngestion,
  isConcurrentIngestion,
  isMissingIngestionRunsTable,
  MISSING_INGESTION_RUNS_MESSAGE,
} from "@/lib/ingestionRuns";
import { claimState } from "@/lib/ingestSteps";
import { readRunProgress } from "@/lib/runProgress";
import { del } from "@vercel/blob";

/**
 * `request_document` records a gap in the corpus. By default it deliberately
 * does not fetch anything: `/mcp` is public (see middleware.ts), so this is an
 * unauthenticated write, and a tool that downloaded any model-supplied URL
 * server-side would be an open SSRF proxy. The URL is stored as a suggestion
 * and is only ever fetched after a signed-in human approves it on the upload
 * page.
 *
 * `autoIngest` is the one exception, and it is bounded by a *host allowlist*
 * rather than by a credential. The reasoning is worth keeping, because the
 * obvious alternative — reuse `MCP_INGEST_SECRET`, as `submit_schedule` does —
 * does not address what is actually at risk here:
 *
 *   - SSRF is already handled. `assertPublicHost` resolves the hostname and
 *     checks the resolved addresses on every redirect hop, so an internal
 *     address cannot be reached whoever asks.
 *   - What remains is (a) public Blob storage as free arbitrary file hosting,
 *     (b) unauthenticated spend — one Sonnet parse plus roughly eighty Haiku
 *     calls per document, billed to our Anthropic account through BYOK, and
 *     (c) corpus poisoning: a planted PDF becoming a *cited regulatory source*
 *     that `search_docs` hands back with a blob URL attached.
 *   - (c) is the one that matters, and a secret does not bound it. A secret
 *     bounds *who* may ingest; only an allowlist bounds *what* may be ingested.
 *     Anyone holding a leaked secret could still name any URL on the internet.
 *
 * So the set of fetchable publishers is a code-level decision, reviewed in a
 * diff, and is deliberately **not** overridable by a runtime credential. See
 * lib/publishers.ts, which also records why AEMO is absent.
 *
 * A URL that is not on the list is not an error: nothing was offered and
 * rejected, so the `request_document` contract still applies and the request
 * is queued for a human exactly as it always was. That is the difference from
 * `submit_schedule`, whose third outcome refuses *and* writes nothing —
 * a hostname is not a credential.
 */
export function registerRequestDocumentTool(server: McpServer): void {
  server.registerTool(
    "request_document",
    {
      title: "request_document",
      description:
        "Request that a document be added to the knowledge base. Use this " +
        "only after search_docs and search_graph have both failed to find a " +
        "document you need — it is for gaps in the corpus, not for retrieval. " +
        "BEFORE calling this, read the `kb://documents` resource and confirm " +
        "the document is not already indexed under a different name: search " +
        "can miss a document that is present, and a file name rarely matches " +
        "the official title. Set `checkedIndexedDocuments` to true only once " +
        "you have actually read that resource and checked. " +
        "Nothing is added automatically: the request goes to a review queue " +
        "for a human to approve or reject, so tell the user you have logged " +
        "the request rather than implying the document is now available. " +
        "Give the document's full official title, not a paraphrase, and say " +
        "in `reason` what question it would have answered. " +
        "Include `sourceUrl` whenever you can find one — a request carrying a " +
        "direct link to the PDF can be approved and ingested in one action, " +
        "while one without it stalls until a human goes and finds the file. " +
        "It is worth a search to locate the publisher's download link before " +
        "calling this. " +
        "Set `autoIngest` to true to have the document fetched and ingested " +
        "immediately when its `sourceUrl` is on a small allowlist of publisher " +
        "hosts (currently: " +
        AUTO_INGEST_HOSTS.join(", ") +
        "). Any other host is still queued for human review, so autoIngest is " +
        "always safe to set — but check the response before telling the user " +
        "the document is available: only `status: \"ingesting\"` means it is " +
        "actually being added, and even then it takes a few minutes to become " +
        "searchable.",
      inputSchema: z.object({
        title: z
          .string()
          .min(3)
          .max(MAX_TITLE_LENGTH)
          .describe("Full official title of the document, as it would be published"),
        reason: z
          .string()
          .max(MAX_REASON_LENGTH)
          .describe("What the document is needed for — the question it would answer")
          .optional(),
        sourceUrl: z
          .string()
          .max(MAX_URL_LENGTH)
          .describe(
            "Direct https:// link to the PDF itself, not a landing or search page. " +
              "Strongly preferred: it is what lets a reviewer approve and ingest in " +
              "one action. Omit only if you genuinely cannot find one"
          )
          .optional(),
        requestedBy: z
          .string()
          .max(200)
          .describe("Who or what is asking, if the client knows")
          .optional(),
        autoIngest: z
          .boolean()
          .describe(
            "Fetch and ingest the document now, without waiting for human review. " +
              "Only honoured when sourceUrl points at an allowlisted publisher host " +
              "(" +
              AUTO_INGEST_HOSTS.join(", ") +
              "); any other host falls back to the review queue and the response says so"
          )
          .optional(),
        checkedIndexedDocuments: z
          .boolean()
          .describe(
            "True only if you have read the kb://documents resource and confirmed " +
              "this document is not already indexed under a different name"
          ),
      }),
    },
    async ({ title, reason, sourceUrl, requestedBy, autoIngest, checkedIndexedDocuments }) => {
      try {
        const trimmed = title.trim();

        // The client is asked to check kb://documents first. Refusing here
        // rather than trusting the flag to be set thoughtfully is the point:
        // it makes the resource read part of the protocol instead of advice
        // buried in a description the model may skim.
        if (!checkedIndexedDocuments) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `No request was created. Read the \`kb://documents\` resource first ` +
                  `and confirm "${trimmed}" is not already indexed under a different ` +
                  `name — file names rarely match official titles, so search missing ` +
                  `it is not proof it is absent. Then call again with ` +
                  `checkedIndexedDocuments: true.`,
              },
            ],
            structuredContent: { created: false, reason: "index-not-checked", title: trimmed },
          };
        }

        // The authoritative check, regardless of what the client attested.
        // Compared on tokens rather than with LIKE: a request carries a prose
        // title ("B2B Procedure: Technical Delivery Specification") while the
        // corpus stores a file name ("B2B-Procedure-Technical-Delivery-Spec-
        // v3.2.pdf"), and no substring of one appears in the other.
        const url = sourceUrl?.trim() || null;

        // One read serving two different "do we already have this?" questions:
        // the title comparison below, and the exact-URL check that guards the
        // unattended path. `source_url` is created by hand like every other
        // column here, so a deployment that has not run the migration still
        // gets the title check rather than an error.
        let indexed: { name: string; sourceUrl: string | null }[];
        try {
          const rows = await sql`SELECT name, source_url FROM uploads`;
          indexed = rows.map((row) => ({
            name: row.name as string,
            sourceUrl: (row.source_url as string | null) ?? null,
          }));
        } catch (error) {
          if (!isMissingSourceUrlColumn(error)) throw error;
          console.warn(`[request_document] ${MISSING_SOURCE_URL_MESSAGE}`);
          const rows = await sql`SELECT name FROM uploads`;
          indexed = rows.map((row) => ({ name: row.name as string, sourceUrl: null }));
        }

        // Exact evidence before fuzzy evidence. A URL already recorded in
        // `uploads.source_url` names *this file*; two byte-identical copies of
        // one AEMO procedure sit in the corpus under names a browser's
        // "-2"/"-3" download suffix made distinct, so a file name is not an
        // identity either — see db/uploads_source_url.sql. Checked for every
        // caller, not just the unattended one: a request for a document
        // already held is not worth queueing whoever asks. The precedence and
        // the bar for refusing are in `indexedDocumentDecision`, which is
        // where the measurement behind both is recorded.
        const decision = indexedDocumentDecision(trimmed, url, indexed);

        if (decision.kind === "same-document") {
          const byUrl = decision.via === "url";
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `No request was created — the knowledge base already holds ` +
                  (byUrl
                    ? `the document at that URL, indexed as "${decision.name}". `
                    : `"${decision.name}", whose name accounts for every word of ` +
                      `"${trimmed}". `) +
                  `Search again using that exact name.` +
                  (byUrl
                    ? ""
                    : ` If you are certain it is a different document, call again ` +
                      `with its sourceUrl: an exact URL settles what a title cannot. ` +
                      `Do not pad the title to get past this.`),
              },
            ],
            structuredContent: {
              created: false,
              reason: byUrl ? "already-ingested" : "already-indexed",
              title: trimmed,
              sourceUrl: url,
              indexedAs: decision.name,
              matchedOn: decision.via,
            },
          };
        }

        // Similar names, none of them conclusive. Advisory from here: carried
        // on whatever response this call ends with rather than ending it,
        // because a refusal leaves nothing behind and the gap it creates is
        // invisible — no row, nothing in the review queue, no record that a
        // document was wanted and turned away. Logged as well, since a call
        // that proceeds past a near-match is worth being able to find later.
        const possibleDuplicates = decision.matches;
        if (possibleDuplicates.length > 0) {
          console.warn(
            `[request_document] "${trimmed}" resembles ` +
              possibleDuplicates
                .map((m) => `${m.name} (${Math.round(m.coverage * 100)}%)`)
                .join(", ") +
              `; proceeding, because no indexed name accounts for all of it`
          );
        }

        const pending = (
          (await sql`
            SELECT id, title, source_url FROM document_requests WHERE status = 'pending'
          `) as { id: string; title: string; source_url: string | null }[]
        ).map((row) => ({ id: row.id, title: row.title, sourceUrl: row.source_url }));

        const publisher = url ? publisherForUrl(url) : null;
        // Matched on the URL as well as the title. A queue keyed on prose let
        // one leading "AER " hold two rows for one file — see
        // `matchPendingRequest`.
        const duplicate = matchPendingRequest(trimmed, url, pending);

        // What an unattended ingest may do to a row a human is still holding.
        // The reasoning is with `pendingDuplicateAction`; the short version is
        // that this used to resolve that row and repoint it at the caller's
        // URL, so a model could approve a human's review item and silently
        // change which document it was for. "refuse" falls into the early
        // return below, which is already the right answer: the queue is where
        // a human picks between two documents sharing a title.
        const onDuplicate =
          duplicate && url ? pendingDuplicateAction(duplicate.sourceUrl, url) : null;

        const willIngest =
          autoIngest === true &&
          url !== null &&
          publisher !== null &&
          onDuplicate !== "refuse";

        if (duplicate && !willIngest) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `"${trimmed}" is already in the review queue awaiting approval. ` +
                  `No second request was created.` +
                  (onDuplicate === "refuse"
                    ? ` It was not auto-ingested either: the queued request names a ` +
                      `different source URL, so two documents are in play under one ` +
                      `title. That is for a human to settle — do not retry with ` +
                      `autoIngest.`
                    : ""),
              },
            ],
            structuredContent: {
              created: false,
              reason: "already-requested",
              requestId: duplicate.id,
              title: trimmed,
              autoIngestRefused: onDuplicate === "refuse",
            },
          };
        }

        // Set only where an allowed host was refused for a name clash, so the
        // pending response below can say which document it collided with
        // rather than leaving the caller to infer it from prose.
        let nameClash: string | null = null;

        if (willIngest && url) {
          // Chunk ids are built from the file name, so two documents sharing
          // one name share an id namespace and the second overwrites the
          // first. The URL check above did not match, so this is a different
          // URL arriving at the same name — exactly the case a human should
          // look at, and the queue is where that happens.
          const fileName = fileNameFromUrl(url, trimmed, PDF_KIND);
          const clash = indexed.find((row) => normalizeName(row.name) === normalizeName(fileName));

          if (!clash) {
            // `downloadToBlob` otherwise bounds only what Blob will hold
            // (500 MB). With nobody watching, a PDF over the parse ceiling
            // would transfer in full, write to Blob, start a workflow and die
            // in `createMarkdown` as a FatalError — paid for, with nothing to
            // show and no-one reading the log.
            const ceiling = Math.min(
              MAX_UPLOAD_BYTES,
              maxInlinePdfBytes(MARKDOWN_MODEL) ?? MAX_UPLOAD_BYTES
            );

            let uploaded;
            try {
              uploaded = await downloadToBlob(url, fileName, PDF_KIND, ceiling);
            } catch (error) {
              // Through the shared helper, not `error.message`. Two reasons,
              // and the second is the one this file has to answer for: a
              // wrapped refusal (the size cap, via `put`) would otherwise be
              // described as an internal failure; and this string lands in a
              // column `ingestion_status` serves to *unauthenticated* callers,
              // so an arbitrary message must not go into it verbatim.
              const detail = describeFetchFailure(error);
              if (!isFetchRefusal(error)) {
                console.error("[request_document] auto-ingest fetch failed:", error);
              }

              // The gap is still real, so it is still recorded — but as a
              // pending request carrying why the fetch failed, which is both
              // what a reviewer needs and what `ingestion_status` reads back.
              // The queue cap sits at the bottom of this handler, *after* the
              // auto-ingest block, so this INSERT was never behind it: a caller
              // naming a host that answers 403 could grow the pending queue
              // without bound, one distinct title at a time, and every row would
              // look like an ordinary unreviewed request. Only the INSERT is
              // gated — an UPDATE of a row that already exists adds none.
              const failedId = duplicate?.id ?? uuidv4();
              let recorded = true;
              if (duplicate) {
                await sql`
                  UPDATE document_requests SET status_detail = ${detail} WHERE id = ${failedId}
                `;
              } else if (pending.length >= MAX_PENDING_REQUESTS) {
                recorded = false;
                console.warn(
                  `[request_document] review queue full (${MAX_PENDING_REQUESTS} pending); ` +
                    `not recording the failed fetch of ${url}`
                );
              } else {
                await sql`
                  INSERT INTO document_requests (id, title, reason, source_url, requested_by, status_detail)
                  VALUES (
                    ${failedId},
                    ${trimmed},
                    ${reason?.trim() || null},
                    ${url},
                    ${requestedBy?.trim() || null},
                    ${detail}
                  )
                `;
              }

              // Returned, not merely logged: "Source returned 403 Forbidden"
              // is precisely what stops a caller retrying a host that will
              // never answer. Per .claude/rules/mcp-tools.md the reader here
              // is a model, not a browser.
              return {
                isError: true,
                content: [
                  {
                    type: "text" as const,
                    text:
                      `Could not fetch "${trimmed}" from ${url}: ${detail}. Nothing was ` +
                      (recorded
                        ? `ingested. The request was logged for human review with that ` +
                          `failure attached`
                        : `ingested, and the review queue is full ` +
                          `(${MAX_PENDING_REQUESTS} pending), so nothing was recorded ` +
                          `either`) +
                      ` — do not tell the user the document is available, and do not ` +
                      `retry the same URL.`,
                  },
                ],
                structuredContent: {
                  created: recorded,
                  requestId: recorded ? failedId : null,
                  title: trimmed,
                  status: "pending",
                  sourceUrl: url,
                  reason: "fetch-failed",
                  detail,
                },
              };
            }

            // Claim the document before starting anything, exactly as
            // POST /api/upload does. Without this the public path had no
            // concurrency guard at all: `ingestion_runs`' primary key is what
            // stops two callers naming one document from running two
            // `ingestPdf` workflows over the same chunk ids, and the row is
            // also the only handle on a run that dies *during* the parse —
            // `recordResumePoint` writes one from inside the workflow, which
            // is too late to help a parse that never banked.
            try {
              await beginIngestionRun({
                fileName: uploaded.fileName,
                sizeBytes: uploaded.sizeBytes,
                blob: {
                  url: uploaded.url,
                  downloadUrl: uploaded.downloadUrl,
                  pathname: uploaded.pathname,
                },
              });
            } catch (error) {
              if (isConcurrentIngestion(error)) {
                // Lost the race. The blob this call just wrote is orphaned —
                // each download gets its own uuid-prefixed pathname, so
                // deleting it cannot touch the live ingestion's copy. Not
                // awaited, for the reason POST /api/upload gives: cleanup must
                // never delay the response.
                void del(uploaded.url).catch((cleanup) =>
                  console.warn(
                    `[request_document] could not delete orphaned blob ${uploaded.pathname}:`,
                    cleanup
                  )
                );
                // The row this collided with is not necessarily a live run.
                // Nothing clears a claim on failure, so this refusal used to
                // tell every later caller the document was "already being
                // ingested" forever. Ask the runtime what became of the run
                // the row names before saying anything about it — see
                // `claimState`.
                const held = await getIncompleteIngestion(uploaded.fileName).catch(
                  (lookup: unknown) => {
                    console.warn(
                      `[request_document] could not read the claim on ${uploaded.fileName}:`,
                      lookup
                    );
                    return null;
                  }
                );
                const heldRunId = held?.runId ?? null;
                const heldProgress = heldRunId
                  ? await readRunProgress(heldRunId).catch((lookup: unknown) => {
                      console.warn(
                        `[request_document] could not read run ${heldRunId}:`,
                        lookup
                      );
                      return null;
                    })
                  : null;
                const state = claimState(heldProgress);

                const since = held ? ` The claim has stood since ${held.updatedAt}.` : "";
                // Worth saying explicitly: it decides whether finishing the run
                // re-pays for the Sonnet parse, and it is the reason a stale
                // claim is not simply taken over and overwritten.
                const banked = held?.markdownUrl
                  ? ` Its PDF→Markdown parse is already banked, so finishing that run ` +
                    `does not re-parse the PDF.`
                  : "";
                const stopped =
                  heldProgress?.failedStepLabel
                    ? `failed at ${heldProgress.failedStepLabel}`
                    : heldProgress?.status === "cancelled"
                      ? "was cancelled"
                      : "stopped";

                const explanation: Record<typeof state, string> = {
                  running:
                    `"${uploaded.fileName}" is already being ingested by a run in ` +
                    `flight${heldProgress?.currentStepLabel ? ` (${heldProgress.currentStepLabel})` : ""}, ` +
                    `so this call started nothing. Call ingestion_status with that file ` +
                    `name to see how it is doing.`,
                  stopped:
                    `"${uploaded.fileName}" is claimed by a run that ${stopped}, and that ` +
                    `claim is what stopped this call — nothing is in flight and nothing ` +
                    `was started, so do not report the document as on its way.${since}` +
                    `${banked} Auto-ingest cannot clear the claim; finishing or ` +
                    `discarding that run is a signed-in operator's action on the ` +
                    `upload page.`,
                  finished:
                    `"${uploaded.fileName}" is claimed by a run that completed, so the ` +
                    `claim row is a leftover rather than work in flight — the delete ` +
                    `that clears it is best-effort.${since} Call ingestion_status with ` +
                    `that file name to see whether the document is actually searchable.`,
                  unknown:
                    `"${uploaded.fileName}" is claimed, but this app cannot account for ` +
                    `the run that claimed it: ${heldRunId ? "the workflow runtime has forgotten that run" : "the row names no run"}. ` +
                    `It may be stranded rather than running, so do not report the ` +
                    `document as on its way.${since}${banked} Call ingestion_status with ` +
                    `that file name, which reads the stores rather than the runtime.`,
                };

                return {
                  content: [{ type: "text" as const, text: explanation[state] }],
                  structuredContent: {
                    created: false,
                    reason:
                      state === "running" ? "already-ingesting" : `claim-held-${state}`,
                    title: trimmed,
                    sourceUrl: url,
                    fileName: uploaded.fileName,
                    claim: {
                      state,
                      runId: heldRunId,
                      runStatus: heldProgress?.status ?? null,
                      failedStepLabel: heldProgress?.failedStepLabel ?? null,
                      resumable: held ? held.markdownUrl !== null : null,
                      heldSince: held?.updatedAt ?? null,
                    },
                  },
                };
              }
              if (isMissingIngestionRunsTable(error)) {
                // Ingestion predates this table and still works without it; it
                // just cannot be recovered or deduplicated. Say so once, in the
                // log, rather than refusing a document that is already fetched.
                console.warn(`[request_document] ${MISSING_INGESTION_RUNS_MESSAGE}`);
              } else {
                throw error;
              }
            }

            const run = await start(ingestPdf, [
              {
                fileName: uploaded.fileName,
                sizeBytes: uploaded.sizeBytes,
                blob: {
                  url: uploaded.url,
                  downloadUrl: uploaded.downloadUrl,
                  pathname: uploaded.pathname,
                },
                sourceUrl: url,
              },
            ]);

            // Best-effort, as in POST /api/upload: the claim row is what
            // matters and is already written, and the run id only saves a
            // lookup when resuming.
            await attachRun(uploaded.fileName, run.runId).catch((error) =>
              console.warn(
                `[request_document] could not attach run to ${uploaded.fileName}:`,
                error
              )
            );

            // Every auto-ingest leaves a `document_requests` row behind, even
            // though no human approved it. That row is the only place the run
            // id is joined to a title, and it is what `ingestion_status`
            // answers from.
            const requestId = duplicate?.id ?? uuidv4();
            if (duplicate) {
              // `COALESCE`, never a plain assignment. `pendingDuplicateAction`
              // has already refused the case where the row names a different
              // document, so this can only be filling a null or restating the
              // same URL — and writing it that way means a future change to
              // that decision still cannot destroy what a human recorded.
              await sql`
                UPDATE document_requests
                SET status = 'approved', run_id = ${run.runId}, resolved_at = NOW(),
                    source_url = COALESCE(source_url, ${url}), status_detail = NULL
                WHERE id = ${requestId}
              `;
            } else {
              await sql`
                INSERT INTO document_requests (id, title, reason, source_url, requested_by, status, run_id, resolved_at)
                VALUES (
                  ${requestId},
                  ${trimmed},
                  ${reason?.trim() || null},
                  ${url},
                  ${requestedBy?.trim() || null},
                  'approved',
                  ${run.runId},
                  NOW()
                )
              `;
            }

            return {
              content: [
                {
                  type: "text" as const,
                  text:
                    `Fetching "${trimmed}" from ${publisher?.name ?? "the publisher"} and ` +
                    `ingesting it now as ${uploaded.fileName} (run ${run.runId}). It is ` +
                    `NOT searchable yet — parsing, embedding and graph extraction take a ` +
                    `few minutes. Call ingestion_status with this run id to see whether it ` +
                    `finished, and do not cite the document until it has.` +
                    (possibleDuplicates.length > 0
                      ? ` Note it resembles ${possibleDuplicates
                          .map((m) => `"${m.name}"`)
                          .join(", ")} — similar enough to be worth a look, not similar ` +
                        `enough to be the same document.`
                      : ""),
                },
              ],
              structuredContent: {
                created: true,
                requestId,
                title: trimmed,
                status: "ingesting",
                sourceUrl: url,
                fileName: uploaded.fileName,
                runId: run.runId,
                publisher: publisher?.name ?? null,
                // Indexed documents with similar names, none of which accounts
                // for the whole title. Advisory — this ingest went ahead.
                possibleDuplicates,
              },
            };
          }

          // Fell through on a name clash. The queue path below records it.
          nameClash = clash.name;
          console.warn(
            `[request_document] not auto-ingesting ${url}: ` +
              `"${fileName}" clashes with the indexed "${clash.name}"`
          );
        }

        if (pending.length >= MAX_PENDING_REQUESTS) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `The review queue is full (${MAX_PENDING_REQUESTS} pending requests). ` +
                  `No request was created; ask the operator to work through the queue.`,
              },
            ],
            structuredContent: { created: false, reason: "queue-full", title: trimmed },
          };
        }

        const id = uuidv4();
        await sql`
          INSERT INTO document_requests (id, title, reason, source_url, requested_by)
          VALUES (
            ${id},
            ${trimmed},
            ${reason?.trim() || null},
            ${sourceUrl?.trim() || null},
            ${requestedBy?.trim() || null}
          )
        `;

        // Reflect back what the request can actually do, rather than a flat
        // acknowledgement: with a link a reviewer approves and ingestion
        // starts; without one the request sits until someone hunts the file
        // down, and the model is the party best placed to have found it.
        let followUp = url
          ? `A reviewer can approve it and the PDF will be fetched from ${url} automatically.`
          : `No source URL was supplied, so it cannot be approved until someone locates ` +
            `the PDF by hand. If you can find a direct link to the file, say so — it can ` +
            `be added when the request is reviewed.`;

        // Say why autoIngest did not happen, naming the condition rather than
        // silently ignoring the flag. A model that asked for immediate
        // ingestion and got a queue entry will otherwise report the document
        // as added.
        // ...and in a field, not only in the prose. `content[0].text` is not
        // what a client reads: at least one surfaces `structuredContent` alone,
        // so three branches that call for three different responses — supply a
        // link, stop retrying this host, let a human settle a name collision —
        // arrived as one indistinguishable `status: "pending"` with no reason
        // at all, while the fetch-failed branch a few lines up has carried one
        // all along. The name clash is the one that matters: it is the only
        // pending state a caller should not try to resolve by itself.
        if (possibleDuplicates.length > 0) {
          followUp +=
            ` The corpus already holds ${possibleDuplicates
              .map((m) => `"${m.name}"`)
              .join(", ")}, which may or may not be the same document — worth a ` +
            `reviewer's glance before approving.`;
        }

        let pendingReason: string | null = null;
        if (autoIngest === true) {
          if (!url) {
            pendingReason = "no-source-url";
            followUp +=
              ` autoIngest was requested but no sourceUrl was given, so there was ` +
              `nothing to fetch.`;
          } else if (!isAutoIngestable(url)) {
            pendingReason = "host-not-allowed";
            followUp +=
              ` autoIngest was requested but ${url} is not on the allowlist of ` +
              `publisher hosts this server will fetch from (${AUTO_INGEST_HOSTS.join(", ")}), ` +
              `so it was queued for human review instead. That is a deliberate limit, ` +
              `not a transient failure — asking again with the same host will not ` +
              `change it.`;
          } else {
            pendingReason = "file-name-taken";
            followUp +=
              ` autoIngest was requested and the host is allowed, but the file name ` +
              `it would be stored under is already taken by a different document` +
              (nameClash ? ` ("${nameClash}")` : "") +
              `, so a human needs to look at it.`;
          }
        }

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Logged a request for "${trimmed}". It is queued for human review ` +
                `and is not searchable yet — tell the user the request was recorded, ` +
                `not that the document is available. ${followUp}`,
            },
          ],
          structuredContent: {
            created: true,
            requestId: id,
            title: trimmed,
            status: "pending",
            sourceUrl: url,
            // Explicit so a client can surface "needs a link" without parsing prose.
            awaitingSourceUrl: url === null,
            // Null when autoIngest was never asked for — queued review is then
            // the contract, not a refusal of anything.
            reason: pendingReason,
            // The document whose name this one would have overwritten. Named
            // because a caller can act on it: search for that name first.
            clashesWith: nameClash,
            // Indexed documents with similar names. These no longer refuse the
            // request — they ride along so the row a human reviews says what it
            // might duplicate.
            possibleDuplicates,
          },
        };
      } catch (error) {
        console.error("[request_document] failed:", error);

        // One known, actionable condition, lifted out of the generic branch.
        // Left there it reaches the model as `relation "document_requests"
        // does not exist` — which it cannot act on, may relay as "the feature
        // is broken", and which puts a raw driver error on a public
        // unauthenticated endpoint for no benefit.
        if (isMissingTable(error)) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text:
                  `The document request queue is not set up on this server, so ` +
                  `"${title.trim()}" was NOT recorded. Tell the user the request could ` +
                  `not be logged — do not imply it is queued or that the document ` +
                  `will be added. An operator needs to run db/document_requests.sql ` +
                  `against the database first.`,
              },
            ],
            structuredContent: {
              created: false,
              reason: "queue-not-provisioned",
              title: title.trim(),
            },
          };
        }

        // Lost a race against another client asking for the same document.
        // The pre-insert check above cannot see a row that was not committed
        // when it ran, so the unique index is what actually settles it — and
        // its constraint name is no more use to a model than a relation error.
        if (isDuplicatePendingRequest(error)) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `"${title.trim()}" is already in the review queue awaiting approval — ` +
                  `another request for it arrived first. No second request was created.`,
              },
            ],
            structuredContent: {
              created: false,
              reason: "already-requested",
              title: title.trim(),
            },
          };
        }

        // Everything else keeps the real message, per .claude/rules/mcp-tools.md.
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Could not record the document request: ${
                error instanceof Error ? error.message : String(error)
              }`,
            },
          ],
        };
      }
    }
  );
}
