import { IngestInput, recordUpload } from "./steps/recordUpload";
import { uploadMarkdown } from "./steps/uploadFile";
import { createMarkdown, fetchMarkdown } from "./steps/pdfReader";
import { contextualizeChunks } from "./steps/contextualizeChunks";
import { createEmbeddings } from "./steps/createEmbeddings";
import { extractGraph } from "./steps/extractGraph";
import { extractFigures } from "./steps/extractFigures";
import { embedFigures } from "./steps/embedFigures";
import { extractProcesses, sourcesFromFigures } from "./steps/extractProcesses";
import { classifyDocument } from "./steps/classifyDocument";
import { markResumePoint, type ResumePoint } from "./steps/resumePoint";

export async function ingestPdf(input: IngestInput) {
  "use workflow";

  // No upload step: the browser put the PDF in Blob before this run started.
  const blob = input.blob;
  const markdown = await createMarkdown(blob.url);

  // Persisted so a future re-embed can skip the PDF→Markdown step
  // entirely instead of re-parsing the PDF from scratch every time.
  const markdownUrl = await uploadMarkdown(input.fileName, markdown);

  // Everything a retry needs, written to the journal before the steps that
  // actually tend to fail. See resumeIngest below.
  await markResumePoint(input.fileName, input.sizeBytes, blob, markdownUrl);

  // What kind of document this is, from the Markdown that is now banked. Its
  // own step because it is the cheapest call here and a retry of anything
  // after it must not re-pay for it — and because it never throws, so a
  // document that cannot be classified is still fully ingested.
  const classification = await classifyDocument(input.fileName, markdown);

  const chunkContexts = await contextualizeChunks(input.fileName, markdown);
  const { chunkCount, title } = await createEmbeddings(input.fileName, blob, markdown, chunkContexts);

  // Separate step from createEmbeddings: extraction is the expensive, flaky
  // part, and a retry here shouldn't re-embed every chunk. It re-derives
  // chunks from the markdown rather than receiving them, so the workflow
  // doesn't have to durably persist the whole document twice.
  const { entityCount, relationCount } = await extractGraph(input.fileName, markdown);

  // Figures are additive: they carry their own vector-ID namespace, so nothing
  // here moves a text chunk ID or the chunkIds extractGraph stored on Neo4j
  // relationships. Placed after extractGraph so a figure failure cannot cost
  // the graph, which is the more expensive of the two.
  const { figures, report: figureReport } = await extractFigures(
    input.fileName,
    blob.url,
    markdown
  );
  const { figureCount } = await embedFigures(input.fileName, blob, markdown, figures);

  // Last, and after the figures it reads: a figure carries the process in its
  // arrows, and this is the step that turns them into something a model can
  // follow. Newest and flakiest of the lot, so a failure here costs nothing
  // that came before it — the same reason figures sit after the graph.
  const processReport = await extractProcesses(
    input.fileName,
    blob,
    markdown,
    sourcesFromFigures(input.fileName, figures)
  );

  await recordUpload(
    input.fileName,
    input.sizeBytes,
    blob,
    chunkCount,
    markdownUrl,
    // Null for a browser upload. Set when the server fetched the PDF itself,
    // which is the only case where "have we already ingested this URL?" has an
    // answer — see db/uploads_source_url.sql.
    input.sourceUrl ?? null,
    classification.category,
    classification.categoryRaw
  );

  return {
    fileName: input.fileName,
    chunks: chunkCount,
    title,
    entities: entityCount,
    relations: relationCount,
    figures: figureCount,
    processes: processReport.processCount,
    // Carried so the progress card can explain a zero instead of just printing
    // it. See FigureReport / ProcessReport.
    figureReport,
    processReport,
    category: classification.category,
    // Why it is null, when it is. Carried for the same reason figureReport is:
    // a zero that cannot explain itself is read as a bug in the pipeline.
    categoryProblem: classification.problem,
  };
}

/**
 * Retry of a failed `ingestPdf`, picking up from the markdown that run already
 * persisted. A failed run is terminal — the runtime cannot resume it in place
 * (re-enqueueing a failed run is a no-op), so this is a fresh run that simply
 * starts past the work that already succeeded: the PDF is not re-uploaded and,
 * crucially, the PDF→Markdown parse never runs again.
 *
 * The tail is deliberately identical to `ingestPdf`'s and to
 * `reembedDocument`'s — the same steps in the same order, so chunk boundaries
 * and IDs stay in sync between Upstash and Neo4j (see the chunking invariant
 * in CLAUDE.md). Keep all three in step if any of them changes.
 */
export async function resumeIngest(resume: ResumePoint) {
  "use workflow";

  const markdown = await fetchMarkdown(resume.markdownUrl);

  const classification = await classifyDocument(resume.fileName, markdown);

  const chunkContexts = await contextualizeChunks(resume.fileName, markdown);
  const { chunkCount, title } = await createEmbeddings(
    resume.fileName,
    resume.blob,
    markdown,
    chunkContexts
  );

  const { entityCount, relationCount } = await extractGraph(resume.fileName, markdown);

  // Figures are additive: they carry their own vector-ID namespace, so nothing
  // here moves a text chunk ID or the chunkIds extractGraph stored on Neo4j
  // relationships. Placed after extractGraph so a figure failure cannot cost
  // the graph, which is the more expensive of the two.
  const { figures, report: figureReport } = await extractFigures(
    resume.fileName,
    resume.blob.url,
    markdown
  );
  const { figureCount } = await embedFigures(resume.fileName, resume.blob, markdown, figures);

  const processReport = await extractProcesses(
    resume.fileName,
    resume.blob,
    markdown,
    sourcesFromFigures(resume.fileName, figures)
  );

  await recordUpload(
    resume.fileName,
    resume.sizeBytes,
    resume.blob,
    chunkCount,
    resume.markdownUrl,
    // Explicitly null, as it always was implicitly: `ingestion_runs` has no
    // column for the source URL, so a resumed run cannot carry one. Named here
    // only because the category arguments come after it.
    null,
    classification.category,
    classification.categoryRaw
  );

  return {
    fileName: resume.fileName,
    chunks: chunkCount,
    title,
    entities: entityCount,
    relations: relationCount,
    figures: figureCount,
    processes: processReport.processCount,
    // Carried so the progress card can explain a zero instead of just printing
    // it. See FigureReport / ProcessReport.
    figureReport,
    processReport,
    category: classification.category,
    categoryProblem: classification.problem,
  };
}
