import { getRun } from "workflow/api";
import { getWorld } from "workflow/runtime";
import { parseStepName, parseWorkflowName } from "workflow/observability";
import { WorkflowRunNotFoundError } from "workflow/internal/errors";
import {
  attemptTiming,
  INGEST_STEPS,
  stepsForWorkflow,
  type IngestRunOutcome,
  type IngestRunProgress,
  type IngestRunStatus,
  type IngestStepProgress,
  type IngestStepStatus,
} from "@/lib/ingestSteps";

// ---------------------------------------------------------------------------
// Per-step progress for one workflow run, read live from the runtime.
// ---------------------------------------------------------------------------
// Nothing about a run's steps is persisted outside the workflow journal, so a
// run the runtime has forgotten reports as "unknown" rather than as failed.
//
// This lives in lib/ rather than in the route that first needed it because
// there are now two readers that must agree: `GET /api/uploadStatus`, which the
// upload page polls, and the `ingestion_status` MCP tool, which answers the
// same question for a caller outside the deployment. Two copies would drift on
// exactly the details that are easy to get wrong — `resolveData: "none"`, and
// reading `returnValue` only once a run has completed.
//
// Note this module reaches the runtime directly and is not usable from a step.

// The journal step whose presence means a failed run can be retried from its
// persisted markdown. Never surfaced as a progress step — see lib/ingestSteps.
const RESUME_POINT_STEP = "markResumePoint";

/**
 * The runtime prefixes a step failure with the machine step name and retry
 * count — `Step "step//./app/api/…//createEmbeddings" failed after 3 retries:
 * Upstash upsert rejected…`. The step's label and attempt count are already
 * shown alongside this message, so the prefix is pure noise; keep the part
 * that actually says what went wrong. The full text stays in the server log.
 */
function stripStepPrefix(message: string): string {
  return message.replace(/^Step "[^"]*" failed after \d+ retr(?:y|ies): /, "");
}

interface RawStep {
  status: IngestStepStatus;
  attempt: number;
  error: { message: string; code: string | null } | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string | null;
  retryAfter: string | null;
}

export async function readRunProgress(runId: string): Promise<IngestRunProgress> {
  const run = getRun(runId);

  let status: IngestRunStatus;
  let startedAt: Date | undefined;
  let completedAt: Date | undefined;
  let workflowName: string | null;

  try {
    // getRun() itself is synchronous; the getters are what discover a missing
    // run. A stale ID recovered from sessionStorage lands here routinely, so
    // it degrades to "unknown" rather than failing the whole poll.
    const [runStatus, started, completed, name] = await Promise.all([
      run.status,
      run.startedAt,
      run.completedAt,
      run.workflowName,
    ]);
    status = runStatus;
    startedAt = started;
    completedAt = completed;
    workflowName = parseWorkflowName(name)?.shortName ?? null;
  } catch (error) {
    if (WorkflowRunNotFoundError.is(error)) {
      return unknownRun(runId);
    }
    throw error;
  }

  const steps = await readStepStatuses(runId);
  const expected = stepsForWorkflow(workflowName);
  const outcome = await readOutcome(run, status);

  const progress: IngestStepProgress[] = expected.map((step) => {
    // A branching workflow reports whichever step it actually ran, so an entry
    // may stand for more than one journal name — see FIGURE_STEPS.
    const raw =
      steps.get(step.name) ??
      step.aka?.reduce<RawStep | undefined>((found, name) => found ?? steps.get(name), undefined);
    const status = raw?.status ?? "pending";
    const attempt = raw?.attempt ?? 1;
    const startedAt = raw?.startedAt ?? null;
    const updatedAt = raw?.updatedAt ?? null;
    const retryAfter = raw?.retryAfter ?? null;
    return {
      name: step.name,
      label: step.label,
      status,
      attempt,
      error: raw?.error ?? null,
      startedAt,
      completedAt: raw?.completedAt ?? null,
      updatedAt,
      retryAfter,
      ...attemptTiming({ status, attempt, startedAt, updatedAt, retryAfter }),
    };
  });

  const completedCount = progress.filter((s) => s.status === "completed").length;
  const currentStep = progress.find((s) => s.status === "running");
  const failedStep = progress.find((s) => s.status === "failed");

  return {
    runId,
    status,
    steps: progress,
    completedCount,
    totalCount: progress.length,
    currentStepLabel: currentStep?.label ?? null,
    failedStepLabel: failedStep?.label ?? null,
    error: failedStep?.error ?? null,
    // Offered once a run has stopped for good and left a resume point behind.
    // Cancelled counts as well as failed: `retryUpload` only cares that the
    // markdown was persisted, not why the previous run stopped, so a run
    // cancelled on purpose can still be finished without re-parsing the PDF.
    resumable:
      (status === "failed" || status === "cancelled") &&
      steps.get(RESUME_POINT_STEP)?.status === "completed",
    outcome,
    workflowName,
    startedAt: startedAt?.toISOString() ?? null,
    completedAt: completedAt?.toISOString() ?? null,
  };
}

/**
 * What the run produced, from the workflow's own return value.
 *
 * Read **only** once the run has completed. `run.returnValue` polls on a
 * one-second loop until the run finishes, so asking for it mid-flight would
 * hold a status poll open for the length of the ingestion. For a completed run
 * it resolves on the first read.
 *
 * Not taken from the step journal, which is where the counts physically are:
 * `steps.list` can only resolve *all* step data or none, and a resolved step
 * input carries the whole PDF and the full Markdown. The run's return value is
 * the small end of the same information.
 */
async function readOutcome(
  run: ReturnType<typeof getRun>,
  status: IngestRunStatus
): Promise<IngestRunOutcome | null> {
  if (status !== "completed") return null;

  try {
    const value = (await run.returnValue) as IngestRunOutcome | undefined;
    if (!value || typeof value !== "object") return null;

    // Only the file name and the two reports are forwarded. The rest of a
    // workflow's return value is counts the progress card already has, and
    // forwarding it wholesale would ship whatever a future workflow happens
    // to return.
    //
    // `fileName` is here because it is the join: it says which document this
    // run's figure report is about. Without it `ingestion_status` had to guess,
    // and applied one run's marked-page count to every document in the
    // response — see `markedPagesFor`. Both `ingestPdf` and `resumeIngest`
    // return it; a workflow that does not simply cannot be paired.
    const { fileName, figureReport, processReport } = value;
    // A run that names its document is worth forwarding even with no reports:
    // the name alone is what lets a figureless document be attributed, and
    // returning null for it would put the guess straight back.
    if (!fileName && !figureReport && !processReport) return null;
    return {
      ...(typeof fileName === "string" && fileName ? { fileName } : {}),
      figureReport,
      processReport,
    };
  } catch (error) {
    // Never let the outcome cost the progress: a run whose return value cannot
    // be hydrated has still finished, and the steps above say so.
    console.warn("[runProgress] could not read the run's return value:", error);
    return null;
  }
}

// Maps short step names ("extractGraph") to their latest reported state.
async function readStepStatuses(runId: string): Promise<Map<string, RawStep>> {
  const byName = new Map<string, RawStep>();

  // resolveData: "none" is essential, not an optimisation — a resolved step
  // input carries the whole PDF as a Uint8Array and the full markdown.
  const { data } = await getWorld().steps.list({
    runId,
    resolveData: "none",
  });

  for (const step of data) {
    // Step names are machine-readable ("step//./app/api/upload/steps/…//uploadPdf").
    const shortName = parseStepName(step.stepName)?.shortName;
    if (!shortName) continue;

    // A retried step appears more than once; the highest attempt is current.
    const existing = byName.get(shortName);
    if (existing && existing.attempt > step.attempt) continue;

    byName.set(shortName, {
      status: step.status,
      attempt: step.attempt,
      error: step.error
        ? { message: stripStepPrefix(step.error.message), code: step.error.code ?? null }
        : null,
      startedAt: step.startedAt?.toISOString() ?? null,
      completedAt: step.completedAt?.toISOString() ?? null,
      // Carried for `attemptTiming` alone, which is the only thing that can
      // say how long the *current* attempt has been running rather than how
      // long the step has.
      updatedAt: step.updatedAt?.toISOString() ?? null,
      retryAfter: step.retryAfter?.toISOString() ?? null,
    });
  }

  return byName;
}

function unknownRun(runId: string): IngestRunProgress {
  return {
    runId,
    status: "unknown",
    steps: INGEST_STEPS.map((step) => ({
      name: step.name,
      label: step.label,
      status: "pending" as const,
      attempt: 1,
      error: null,
      startedAt: null,
      completedAt: null,
      updatedAt: null,
      retryAfter: null,
      attemptStartedAt: null,
      attemptStartedFrom: null,
      attemptElapsedMs: null,
      spansAttempts: false,
      pastStepBudget: false,
    })),
    completedCount: 0,
    totalCount: INGEST_STEPS.length,
    currentStepLabel: null,
    failedStepLabel: null,
    error: null,
    resumable: false,
    outcome: null,
    workflowName: null,
    startedAt: null,
    completedAt: null,
  };
}
