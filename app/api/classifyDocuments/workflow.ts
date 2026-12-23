import { fetchMarkdown } from "../upload/steps/pdfReader";
import { classifyDocument } from "../upload/steps/classifyDocument";
import { setDocumentCategory } from "@/lib/documentCategoriesStore";

export interface ReclassifyInput {
  id: string;
  fileName: string;
  markdownUrl: string;
}

/**
 * Put a category on a document that was ingested before there was one.
 *
 * The cheapest workflow in this repo, and that is the whole argument for the
 * column being backfillable at all: the Markdown every document parsed to is
 * already banked in Blob, so this never opens a PDF, never renders a page and
 * never re-runs the parse. One small model call per document, against text
 * that has already been paid for.
 *
 * Two steps rather than one because the fetch and the model call fail in
 * unrelated ways and a retry of the second must not re-pay for the first —
 * the same boundary `resumeIngest` draws. The write is deliberately not a
 * step: `setDocumentCategory` swallows a missing column and returns false,
 * so there is nothing for a retry to recover.
 */
export async function reclassifyDocument(input: ReclassifyInput) {
  "use workflow";

  const markdown = await fetchMarkdown(input.markdownUrl);
  const classification = await classifyDocument(input.fileName, markdown);

  const stored =
    classification.category !== null || classification.categoryRaw !== null
      ? await setDocumentCategory(input.id, classification.category, classification.categoryRaw)
      : false;

  return {
    fileName: input.fileName,
    category: classification.category,
    categoryRaw: classification.categoryRaw,
    // Reported rather than thrown, for the reason the step itself never
    // throws: a document this cannot classify is a document without a
    // category, which is exactly the state it was already in.
    categoryProblem: classification.problem,
    stored,
  };
}
