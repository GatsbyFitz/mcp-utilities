import type { FigureReport } from "@/lib/figures";
import type { ProcessReport } from "@/lib/processes";
import { normalizeName } from "@/lib/upload";

// Shared vocabulary for reporting ingestion progress, used by
// `GET /api/uploadStatus` and by the upload page that polls it.
//
// The order below must match the order the steps are awaited in
// `app/api/upload/workflow.ts`. A step added there but not here is simply
// never reported — progress silently under-counts rather than erroring.

// The PDF is already in Blob before ingestion starts, so there is no upload
// step here — see .claude/conventions/file-uploads.md.
export const INGEST_STEPS = [
  { name: "createMarkdown", label: "Converting to Markdown" },
  { name: "uploadMarkdown", label: "Saving Markdown" },
  { name: "classifyDocument", label: "Classifying" },
  { name: "contextualizeChunks", label: "Contextualising chunks" },
  { name: "createEmbeddings", label: "Embedding" },
  { name: "extractGraph", label: "Extracting graph" },
  { name: "extractFigures", label: "Extracting figures" },
  { name: "embedFigures", label: "Embedding figures" },
  { name: "extractProcesses", label: "Reading processes" },
  { name: "recordUpload", label: "Recording" },
] as const;

// A retry of a failed ingestion starts from the markdown that run already
// persisted, so it never re-uploads the PDF or re-runs the PDF→Markdown parse. Must
// match the awaits in `resumeIngest`.
export const RESUME_STEPS = [
  { name: "fetchMarkdown", label: "Loading saved Markdown" },
  { name: "classifyDocument", label: "Classifying" },
  { name: "contextualizeChunks", label: "Contextualising chunks" },
  { name: "createEmbeddings", label: "Embedding" },
  { name: "extractGraph", label: "Extracting graph" },
  { name: "extractFigures", label: "Extracting figures" },
  { name: "embedFigures", label: "Embedding figures" },
  { name: "extractProcesses", label: "Reading processes" },
  { name: "recordUpload", label: "Recording" },
] as const;

// Adding figures to a document that already has chunks — the `reextractFigures`
// workflow behind POST /api/extractFigures. Short by design: it reuses the
// persisted Markdown and touches neither chunks nor the graph.
//
// The first step is whichever branch the run took. A row with a markdown_url
// fetches it; a legacy row without one regenerates it, and that is a full
// parse rather than a blob GET, so it is much the slowest part of the run and
// showing it as pending would misreport exactly the case that takes longest.
// `aka` lets one reported step stand for either.
export const FIGURE_STEPS = [
  { name: "fetchMarkdown", label: "Loading Markdown", aka: ["createMarkdown"] },
  { name: "extractFigures", label: "Extracting figures" },
  { name: "embedFigures", label: "Embedding figures" },
] as const;

// Reading processes out of figures a document already has — the
// `reextractProcesses` workflow behind POST /api/extractProcesses. Shorter than
// FIGURE_STEPS because it needs neither the PDF nor the Markdown: the figures
// are already in the index, with the image URL and page each one needs.
export const PROCESS_STEPS = [
  { name: "readFigureSources", label: "Loading figures" },
  { name: "extractProcesses", label: "Reading processes" },
] as const;

// One AER schedule workbook — the `ingestSchedule` workflow behind
// POST /api/ingestSchedule. Three steps because they fail differently: reading
// the sheets is deterministic, inferring what the columns mean is the only
// model call, and writing the rows is the only database work.
export const SCHEDULE_STEPS = [
  { name: "readSheetPreviews", label: "Reading sheets" },
  { name: "inferMappings", label: "Reading the column layout" },
  { name: "extractAndStore", label: "Storing observations" },
] as const;

// Backfilling every published quarter — the `backfillSchedules` workflow
// behind POST /api/ingestSchedule/bulk. Two reported stages rather than one
// per workbook: how many workbooks there are is only known after discovery, so
// the second entry stands for the whole fan-out and runs for as long as the
// staging takes. Each workbook's own `ingestSchedule` run reports separately,
// under SCHEDULE_STEPS.
export const BACKFILL_STEPS = [
  { name: "discoverWorkbooks", label: "Finding published quarters" },
  { name: "stageAndStartIngest", label: "Fetching workbooks, starting ingests" },
] as const;

// Registering one reference page — the `indexReferencePage` workflow behind
// `add_reference` and POST /api/indexReference. Three steps because the
// embedding is the only call that leaves the deployment, and a failed vector
// write must not re-pay for it.
export const REFERENCE_STEPS = [
  { name: "recordReference", label: "Recording the reference" },
  { name: "embedReferenceDescriptor", label: "Embedding the description" },
  { name: "storeReferenceVector", label: "Making it searchable" },
] as const;

/** One reported step, optionally standing in for alternative journal names. */
export interface ProgressStep {
  name: string;
  label: string;
  /** Other step names that satisfy this entry, for a branching workflow. */
  aka?: readonly string[];
}

/**
 * `markResumePoint` is deliberately absent from both lists — it writes only to
 * the journal and completes instantly, so surfacing it as a progress step
 * would be noise. Steps in the journal that no list names are ignored.
 */
export function stepsForWorkflow(workflowName: string | null): readonly ProgressStep[] {
  switch (workflowName) {
    case "resumeIngest":
      return RESUME_STEPS;
    case "reextractFigures":
      return FIGURE_STEPS;
    case "reextractProcesses":
      return PROCESS_STEPS;
    case "ingestSchedule":
      return SCHEDULE_STEPS;
    case "backfillSchedules":
      return BACKFILL_STEPS;
    case "indexReferencePage":
      return REFERENCE_STEPS;
    default:
      return INGEST_STEPS;
  }
}

export const INGEST_STEP_COUNT = INGEST_STEPS.length;

/** Step statuses as reported by the workflow runtime. */
export type IngestStepStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

/**
 * Run statuses as reported by the workflow runtime, plus `unknown` for a run
 * the runtime no longer knows about (a stale ID recovered from sessionStorage).
 */
export type IngestRunStatus = IngestStepStatus | "unknown";

const TERMINAL_RUN_STATUSES: readonly IngestRunStatus[] = [
  "completed",
  "failed",
  "cancelled",
  "unknown",
];

/** A run in one of these states will never change again — stop polling it. */
export function isTerminalRunStatus(status: IngestRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

// ---------------------------------------------------------------------------
// What does an existing claim row actually mean?
// ---------------------------------------------------------------------------
// `ingestion_runs`' primary key is the concurrency guard: a second caller
// naming one document collides and is refused. The guard is right, but the
// refusal used to assume the row it collided with belonged to a *live* run,
// and nothing clears a row on failure — `clearIngestionRun` runs only from a
// successful `recordUpload`. So a run that died left a claim that never
// expires, and the refusal told the next caller the document "is already being
// ingested" forever.
//
// That is the dangerous direction, the same one as the double-counted
// jurisdiction: not a visible gap, but a confident claim that the document is
// on its way. `ingestion_status`, reading the same row, said the run had
// failed — two tools, one row, opposite answers, and the one a model is told
// to trust was the wrong one.
//
// The row names its run, and the runtime knows what became of it, so the
// question is answerable rather than guessable. This is the pure half of that
// answer; the caller supplies the progress.

export type ClaimState =
  /** A run is in flight. Refusing a second one is correct. */
  | "running"
  /** The named run finished. The row is a leftover — the delete is best-effort. */
  | "finished"
  /** The run failed or was cancelled. Nothing is coming; do not imply otherwise. */
  | "stopped"
  /** No run id on the row, or the runtime has forgotten it. Cannot tell. */
  | "unknown";

/**
 * Classifies the claim a caller just collided with.
 *
 * Pass null when the row carries no run id, or when the progress read failed —
 * both mean the same thing here, which is that this app does not know. Note
 * `status: "unknown"` is also that case and not a stopped run: the runtime
 * ages runs out, so a long-finished success and a run that died five minutes
 * ago are indistinguishable once it has forgotten them.
 */
export function claimState(
  progress: Pick<IngestRunProgress, "status"> | null
): ClaimState {
  if (progress === null) return "unknown";
  switch (progress.status) {
    case "unknown":
      return "unknown";
    case "completed":
      return "finished";
    case "failed":
    case "cancelled":
      return "stopped";
    default:
      return "running";
  }
}

export interface IngestStepProgress {
  name: string;
  label: string;
  status: IngestStepStatus;
  /** 1 on the first try; higher means the step is being retried. */
  attempt: number;
  /**
   * Why this step failed, straight from the workflow runtime. Present only on
   * a failed step. `stack` is deliberately not carried — it is in the server
   * log, and would dominate every poll response.
   */
  error: { message: string; code: string | null } | null;
  startedAt: string | null;
  completedAt: string | null;
  /** Last write to the step record. See `attemptTiming`. */
  updatedAt: string | null;
  /** When the runtime scheduled the next attempt, if it scheduled one. */
  retryAfter: string | null;
  /** When the *current* attempt began, as far as the journal can say. */
  attemptStartedAt: string | null;
  /** Which field `attemptStartedAt` came from, and so what it measures. */
  attemptStartedFrom: AttemptClock | null;
  /** How long the current attempt has been running, for a running step. */
  attemptElapsedMs: number | null;
  /**
   * True when the only timestamp available is the step's own start on a step
   * that has been retried, so the elapsed figure covers every attempt.
   */
  spansAttempts: boolean;
  /**
   * True when this attempt has run longer than the platform allows a step to
   * run, so it has been killed and the `running` status is stale. Never set off
   * an elapsed figure that spans attempts. See `STEP_BUDGET_MS`.
   */
  pastStepBudget: boolean;
}

// ---------------------------------------------------------------------------
// How long the current attempt has been running
// ---------------------------------------------------------------------------
// There is no attempt-scoped timestamp in the workflow journal. A step is one
// record, updated in place: `attempt` is a counter and `startedAt` is when the
// step first started, measured not moving across a retry — a wedged
// createMarkdown reported `attempt: 2` with `startedAt` still at the original
// start, so the obvious reading of that field is the whole step, not the try
// now in flight.
//
// Two other fields on the same record are closer to the question, and which of
// them is populated is a property of the world implementation rather than
// something this code can assert. So rather than pick one and hope:
//
//   startedAt   always a lower bound: no attempt began before the step did.
//   retryAfter  when the runtime scheduled the next attempt. For a step now on
//               attempt 2 that is when attempt 2 became due.
//   updatedAt   the last write to the record. For a *running* step the last
//               write is the one that started the attempt, so it is the
//               attempt's start; for a finished one it is the finish, which is
//               why it is only consulted while the step is running.
//
// The latest of the candidates that apply wins, because every one of them is a
// lower bound and the latest lower bound is the tightest. `attemptStartedFrom`
// names the winner, so a reader can see which clock they are being given
// instead of inferring it — the same reason `matchedOn` exists on a document.
//
// `spansAttempts` is the honest part. Where nothing but `startedAt` is there on
// a retried step, the elapsed figure is the whole step rather than this
// attempt, and it is an **over**-estimate. A guard that cancels work for
// running too long must not read an over-estimate as grounds to act, so the
// field is reported rather than folded into the number.
//
// And the journal does not record the end of an attempt the platform killed.
// Measured on four parses the runtime had already killed, all reporting at once:
//
//   status: "running", attempt: 1, attemptElapsedMs:  864804
//   status: "running", attempt: 1, attemptElapsedMs:  996412
//   status: "running", attempt: 1, attemptElapsedMs: 1002157
//   status: "running", attempt: 1, attemptElapsedMs: 1071802
//
// Every one is past the step budget, so every one was dead, and every one still
// said `running`. A step record is written by the step, and a function killed at
// the wall clock does not get to write that it stopped — so the figure is wall
// clock since the last write, and the row never learns. That makes "still
// working, wait" and "this died four minutes ago" the same response, which is
// the one distinction this tool exists to draw. `pastStepBudget` draws it from
// the one fact that needs no journal entry: nothing runs past the budget.

/**
 * How long a workflow step may run before the platform kills it.
 *
 * This number is not set here. It is the step function's `maxDuration`, which
 * lives in the Vercel project rather than in this repository — the same kind of
 * setting as the `syd1` region that `app/mcp/route.ts` carries a comment about,
 * and for the same reason: a step killed at the wall clock otherwise reads as a
 * parser that hung. It is written down because two things already depend on it.
 * `INFERENCE_TIMEOUT_MS` is sized by the arithmetic `ceil(sheets / 5) x 75s`
 * fitting inside it, and the api-routes rule forbids a glob in `vercel.json`
 * precisely so the generated step routes keep it.
 *
 * What it is used for here is narrower than enforcing anything: a step whose
 * *own attempt* has been running longer than this was killed, whatever the
 * journal still says, because nothing is allowed to run past it.
 */
export const STEP_BUDGET_MS = 800_000;

/** Where an attempt's start time came from, and therefore what it measures. */
export type AttemptClock = "step" | "retry" | "write";

export interface AttemptTiming {
  attemptStartedAt: string | null;
  attemptStartedFrom: AttemptClock | null;
  attemptElapsedMs: number | null;
  spansAttempts: boolean;
  pastStepBudget: boolean;
}

export function attemptTiming(
  step: {
    status: IngestStepStatus;
    attempt: number;
    startedAt: string | null;
    updatedAt: string | null;
    retryAfter: string | null;
  },
  now: number = Date.now()
): AttemptTiming {
  const candidates: { from: AttemptClock; at: string | null }[] = [
    { from: "step", at: step.startedAt },
    // Only on a retried step: on the first attempt a retryAfter is the retry
    // that has not happened yet, which says nothing about the try in flight.
    { from: "retry", at: step.attempt > 1 ? step.retryAfter : null },
    { from: "write", at: step.status === "running" ? step.updatedAt : null },
  ];

  let best: { from: AttemptClock; ms: number } | null = null;
  for (const candidate of candidates) {
    if (!candidate.at) continue;
    const ms = Date.parse(candidate.at);
    // A timestamp in the future is a schedule, not a start — a step waiting on
    // a retry carries one, and reading it as the attempt's start would report
    // negative elapsed time.
    if (!Number.isFinite(ms) || ms > now) continue;
    if (!best || ms > best.ms) best = { from: candidate.from, ms };
  }

  if (!best) {
    return {
      attemptStartedAt: null,
      attemptStartedFrom: null,
      attemptElapsedMs: null,
      spansAttempts: false,
      pastStepBudget: false,
    };
  }

  const attemptElapsedMs = step.status === "running" ? now - best.ms : null;
  const spansAttempts = step.attempt > 1 && best.from === "step";

  return {
    attemptStartedAt: new Date(best.ms).toISOString(),
    attemptStartedFrom: best.from,
    attemptElapsedMs,
    spansAttempts,
    // Only ever claimed off an attempt-scoped figure. `spansAttempts` marks the
    // case where the elapsed time covers every attempt and so over-states the
    // one in flight, and that is exactly the reading that would call a live
    // attempt dead: a step on attempt 5 passed 800s during attempt 1. The
    // over-estimate is why that field exists; this is the first thing that
    // would have been wrong without it.
    pastStepBudget:
      attemptElapsedMs !== null &&
      !spansAttempts &&
      attemptElapsedMs > STEP_BUDGET_MS,
  };
}

/**
 * What a finished run produced, read from the workflow's own return value.
 *
 * Only ever populated for a completed run: `run.returnValue` polls until the
 * run finishes, so asking for it mid-flight would hang the status poll. Both
 * fields are optional because not every workflow produces both — a process
 * re-scan has no figure report, and a graph rebuild has neither.
 */
export interface IngestRunOutcome {
  /**
   * The document this run was about, straight from the workflow's own return
   * value. It is the join: a figure report and the name of the document it
   * describes come out of the same object, so they cannot be paired with the
   * wrong document — see `markedPagesFor`.
   *
   * Optional because a run whose return value predates this field, or a
   * workflow that returns no file name, still reports its two reports. Absent
   * means "cannot be paired", never "pairs with whatever asked".
   */
  fileName?: string;
  figureReport?: FigureReport;
  processReport?: ProcessReport;
}

// ---------------------------------------------------------------------------
// A document is judged by its own run, not by whichever run the query matched
// ---------------------------------------------------------------------------
// `markedPages` decides whether a document with no figures is correct or
// broken, and `ingestion_status` used to take one scalar for the whole
// response — the first run in the result set that carried a figure report —
// and apply it to every document in it. Its own comment admitted the premise:
// "one run per query in practice". That is false whenever a query matches two
// documents, which is the normal case for a family of guidelines.
//
// Measured, same database, minutes apart, nothing ingested in between, only
// the query text different:
//
//   query "Ring-fencing guideline (electricity transmission) - version 5 - Feb 2025_1.pdf"
//     -> both runs match; the distribution run's report wins (markedPages 0)
//     -> transmission v5: complete, "the Markdown marked no figures"
//   query "electricity transmission) - version 5 - Feb 2025_1"
//     -> only the transmission run matches (markedPages 1)
//     -> transmission v5: incomplete, "the Markdown marked 1 page(s)"
//
// One document, one row, both verdicts, with contradictory reasons — and the
// reason given was not even its own. Earlier verdict bugs were wrong in one
// direction each, which at least let a reader tell which way to discount them;
// this was wrong in both directions and non-deterministic, which removes that.
//
// So a document takes `markedPages` only from a run whose outcome names it.
// Where no run names it, the answer is null, which `ingestionVerdict` already
// reports as `unverified` — the honest answer, and the one that was always
// given for a document whose run has aged out.

/**
 * The marked-page count for one document, from the run that was about it.
 *
 * Names are compared through `normalizeName`, the same rule `ingestion_runs`
 * is keyed on, because a file name reaches this from three directions (the
 * `uploads` row, the workflow's return value and the query) and case and
 * surrounding whitespace differ between them.
 *
 * Returns null when no run names this document, when the naming run carries no
 * figure report, or when a run carries a report but no name. Null is not a
 * missing figure: it is this app declining to judge a figureless document
 * against a count it cannot attribute.
 */
export function markedPagesFor(
  fileName: string,
  runs: readonly { outcome: IngestRunOutcome | null }[]
): number | null {
  const key = normalizeName(fileName);
  if (!key) return null;
  for (const run of runs) {
    const outcome = run.outcome;
    if (!outcome?.fileName || !outcome.figureReport) continue;
    if (normalizeName(outcome.fileName) === key) return outcome.figureReport.markedPages;
  }
  return null;
}

export interface IngestRunProgress {
  runId: string;
  status: IngestRunStatus;
  /** One entry per entry in INGEST_STEPS, in order. */
  steps: IngestStepProgress[];
  completedCount: number;
  totalCount: number;
  /** Label of the step currently in flight, or null once nothing is running. */
  currentStepLabel: string | null;
  /** Label of the step that failed, when the run failed inside a known step. */
  failedStepLabel: string | null;
  /** The failing step's error, surfaced at run level for convenience. */
  error: { message: string; code: string | null } | null;
  /**
   * True when this failed run recorded a resume point — i.e. its markdown was
   * persisted, so POST /api/retryUpload can retry it without re-parsing the
   * PDF. False for a run that failed before the markdown existed.
   */
  resumable: boolean;
  /**
   * What the run produced, once it has completed. Null while it is running,
   * and null for a run whose workflow returns neither report.
   */
  outcome: IngestRunOutcome | null;
  /** Which workflow produced these steps: "ingestPdf" or "resumeIngest". */
  workflowName: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

// ---------------------------------------------------------------------------
// Did the ingestion actually land?
// ---------------------------------------------------------------------------
// "The workflow completed" is not the answer. `recordUpload` is the last step,
// so a completed run does mean a row exists — but a run that *reports* nothing
// at all is the normal outcome when the run id has aged out of the runtime, and
// two documents in the corpus completed their workflow while contributing
// nothing a search can return.
//
// So the signal is read from the stores instead, in three parts:
//
//   1. a row in `uploads`, which only `recordUpload` writes;
//   2. `chunks > 0`, because a document with no chunks is invisible to
//      `search_docs` however cleanly its workflow finished;
//   3. figures — but **conditionally**. `guide-to-cdr-apis.pdf` has 59 chunks
//      and zero figures and is completely correct: it contains no diagrams. A
//      document whose Markdown marked no page with `[Figure:` *should* have no
//      figures, and demanding them would report every prose-only document as
//      broken. The marker count is `figureReport.markedPages`, which is also
//      the gate `extractFigures` itself uses.
//
// The third clause is the one that cannot always be decided. `markedPages` is
// only available from a completed run's return value, so for a document whose
// run the runtime has forgotten there is no way to tell "no diagrams" from
// "the figure pipeline silently did nothing" — which is a real, observed
// failure mode, not a hypothetical (a parse that omits the markers yields zero
// figures and no error). That case reports `unverified` rather than either
// verdict, because guessing it either way would be a claim this app cannot
// support.

export type IngestionVerdict = "complete" | "incomplete" | "unverified";

export interface IngestionEvidence {
  /** A row in `uploads` — written only by `recordUpload`, the final step. */
  recorded: boolean;
  chunks: number;
  /** Counted from the vector index, never from a stored count. */
  figures: number;
  /**
   * Pages the document's Markdown marked with `[Figure:`, or null when no run
   * is left to say. Null is why `unverified` exists.
   */
  markedPages: number | null;
}

export function ingestionVerdict(
  evidence: IngestionEvidence
): { verdict: IngestionVerdict; because: string } {
  if (!evidence.recorded) {
    return {
      verdict: "incomplete",
      because:
        "no row in uploads — recordUpload, the last step of the workflow, has not run",
    };
  }
  if (evidence.chunks <= 0) {
    return {
      verdict: "incomplete",
      because: "recorded in uploads with no chunks, so search_docs cannot return it",
    };
  }
  if (evidence.figures > 0) {
    return {
      verdict: "complete",
      because: `${evidence.chunks} chunks and ${evidence.figures} figures are indexed`,
    };
  }
  if (evidence.markedPages === 0) {
    return {
      verdict: "complete",
      because: `${evidence.chunks} chunks are indexed; the document's Markdown marked no figures, so having none is correct`,
    };
  }
  if (evidence.markedPages === null) {
    return {
      verdict: "unverified",
      because:
        `${evidence.chunks} chunks are indexed and no figures are. No run remains to say whether ` +
        "this document contains diagrams, so a silent figure failure cannot be told apart from a prose-only document",
    };
  }
  return {
    verdict: "incomplete",
    because:
      `${evidence.chunks} chunks are indexed, but the Markdown marked ${evidence.markedPages} ` +
      "page(s) with [Figure: and no figures were stored",
  };
}
