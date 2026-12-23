import { generateText, Output } from "ai";
import * as z from "zod/v4";
import { CATEGORY_MODEL, gatewayByok } from "@/lib/models";
import {
  DOCUMENT_CATEGORIES,
  canonicalCategory,
  categoryVocabulary,
  type DocumentCategory,
} from "@/lib/documentCategories";

// ---------------------------------------------------------------------------
// Step: what kind of document is this
// ---------------------------------------------------------------------------
// One model call per document, against the closed vocabulary in
// `lib/documentCategories.ts`. It is the cheapest call in the pipeline and it
// buys the one thing retrieval cannot do for itself: tell a rule from a report
// about that rule. The words are the same in both.
//
// **It reads the Markdown, not the PDF.** `createMarkdown` has already paid
// for the parse and banked the result, so this costs a few thousand tokens and
// nothing else — and it means a document can be reclassified later, or
// backfilled for the whole corpus, without re-opening a single PDF. That is
// also why this is its own step rather than a few lines inside another one:
// step boundaries are cost boundaries, and a retry of the embeddings must not
// re-pay for a parse, nor a retry of this one for anything at all.
//
// **It degrades to null and never throws.** A document that cannot be
// classified is still a document worth searching, and the parse it is standing
// on is the expensive thing in this pipeline. So every failure here — the call
// refused, the model hedging, an answer outside the vocabulary — ends in a
// null category with whatever was said kept in `categoryRaw`, which is the
// `extractGraph` discipline the workflow-steps rule states: model extraction
// degrades, it does not abort.

/**
 * How much of the Markdown the model sees.
 *
 * The opening is where a document says what it is — the title, the "purpose"
 * or "about this document" section, and the first heading or two — and the
 * body is where it stops saying so and starts being about its subject, which
 * is exactly the material that makes a procedure *about* enforcement look
 * like an enforcement action. Reading further would cost more and classify
 * worse.
 */
const CLASSIFY_CHARS = 6000;

/**
 * One attempt, bounded. The budget comes from the same argument
 * `INFERENCE_TIMEOUT_MS` is sized by: an uncapped call that accepts and then
 * goes quiet takes the whole step with it, and a classification is not worth
 * a single second of a parse's budget. This is a 6k-character prompt with a
 * one-word answer; 60 seconds is a cap on silence, not on the work.
 */
const CLASSIFY_TIMEOUT_MS = 60_000;

export interface DocumentClassification {
  /** One of the six, or null when nothing in the vocabulary matched. */
  category: DocumentCategory | null;
  /** Verbatim, always kept — the only thing a wrong fold can be recomputed from. */
  categoryRaw: string | null;
  /** Why it is null, for the run log. Null when it classified. */
  problem: string | null;
}

const ClassificationSchema = z.object({
  category: z
    .string()
    .describe("Exactly one key from the list. No other value is acceptable."),
  reason: z.string().describe("One short sentence naming the evidence in the text."),
});

function prompt(fileName: string, opening: string): string {
  return [
    "Classify this regulatory or energy-market document into exactly one category.",
    "",
    "Categories — return the key on the left, exactly as written:",
    categoryVocabulary(),
    "",
    "Rules:",
    "- Return exactly one key from the list above. Do not invent a category,",
    "  combine two, or return a category that is not listed.",
    "- Classify what the document *is*, not what it is about. A guideline about",
    "  enforcement is guidance_and_procedures; a penalty notice is",
    "  compliance_and_enforcement.",
    "- Judge from the title, purpose and opening sections. If the opening does",
    "  not say, choose from what the headings imply rather than guessing from",
    "  the publisher.",
    "",
    `File name: ${fileName}`,
    "",
    "Opening of the document:",
    opening,
  ].join("\n");
}

/**
 * Classify a document from its Markdown. Never throws.
 */
export async function classifyDocument(
  fileName: string,
  markdown: string
): Promise<DocumentClassification> {
  "use step";

  const opening = markdown.slice(0, CLASSIFY_CHARS).trim();
  if (!opening) {
    return { category: null, categoryRaw: null, problem: "the Markdown is empty" };
  }

  let raw: string | null = null;
  try {
    const { output } = await generateText({
      model: CATEGORY_MODEL,
      providerOptions: gatewayByok(CATEGORY_MODEL),
      output: Output.object({ schema: ClassificationSchema }),
      abortSignal: AbortSignal.timeout(CLASSIFY_TIMEOUT_MS),
      prompt: prompt(fileName, opening),
    });
    raw = output.category?.trim() || null;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[classifyDocument] ${fileName}: classification failed — ${detail}`);
    return { category: null, categoryRaw: null, problem: `the model call failed: ${detail}` };
  }

  const category = canonicalCategory(raw);
  if (!category) {
    // Logged rather than swallowed, for the reason `matchesKnownMetric` is:
    // falling back silently is the right behaviour and is also how a model
    // inventing values goes unnoticed for a release at a time.
    console.warn(
      `[classifyDocument] ${fileName}: "${raw ?? "(nothing)"}" is not one of ` +
        `${DOCUMENT_CATEGORIES.join(", ")} — stored uncategorised`
    );
    return {
      category: null,
      categoryRaw: raw,
      problem: raw ? `"${raw}" is not in the vocabulary` : "the model named no category",
    };
  }

  console.log(`[classifyDocument] ${fileName}: ${category}`);
  return { category, categoryRaw: raw, problem: null };
}
