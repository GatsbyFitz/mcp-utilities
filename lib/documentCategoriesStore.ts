import { sql } from "@/lib/db";
import { canonicalCategory } from "@/lib/documentCategories";

// ---------------------------------------------------------------------------
// Reading and writing `uploads.category` / `uploads.category_raw`
// ---------------------------------------------------------------------------
// Separate from lib/documentCategories.ts so the vocabulary, the canonical
// form and the prompt text can be imported without `lib/db` constructing a
// client at module load — the same split as lib/figures.ts / lib/figureCounts.ts
// and lib/compliance.ts / lib/complianceStore.ts. It is what lets
// `pnpm verify:document-categories` exercise the vocabulary with no database.

/** Recognises the column being absent, the way `isMissingSourceUrlColumn` does. */
export function isMissingCategoryColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /column .*category(_raw)?.* does not exist/i.test(message);
}

/** Names the file to run. Keep it a path someone can act on directly. */
export const MISSING_CATEGORY_MESSAGE =
  "The uploads.category column does not exist yet — run db/uploads_category.sql against the database.";

/**
 * Write a document's category, and never let it cost anything else.
 *
 * An UPDATE after the row exists rather than more columns on the INSERT, for
 * two reasons. `recordUpload` already branches on whether `source_url` exists,
 * and folding a second optional column into that produces a cross product of
 * INSERT statements that all have to stay in step. And the category is
 * *additive* in the same sense figures and processes are: it is worth having,
 * it is recoverable later from Markdown that is already in Blob, and it is
 * never worth failing an ingestion that has paid for a parse, embeddings and a
 * graph. So a missing column warns and returns false; it does not throw.
 */
export async function setDocumentCategory(
  id: string,
  category: string | null,
  categoryRaw: string | null
): Promise<boolean> {
  // Canonicalised here as well as at the call site, because this is also the
  // backfill route's writer and the column's whole value is that everything in
  // it is one of the six. Anything else is a null with the raw string kept.
  const canonical = canonicalCategory(category);
  try {
    await sql`
      UPDATE uploads
      SET category = ${canonical}, category_raw = ${categoryRaw}
      WHERE id = ${id}
    `;
    return true;
  } catch (error) {
    if (!isMissingCategoryColumn(error)) throw error;
    console.warn(`[documentCategories] ${MISSING_CATEGORY_MESSAGE}`);
    return false;
  }
}

export interface UncategorisedDocument {
  id: string;
  name: string;
  markdownUrl: string | null;
}

/**
 * Documents with no category yet, for the backfill.
 *
 * A row whose `category_raw` is set but whose `category` is null is
 * deliberately **excluded**: it has been classified and the answer was outside
 * the vocabulary, so re-running the same model over the same opening pages
 * would spend money to reach the same null. Those are visible in the table and
 * are a vocabulary question, not a backlog.
 */
export async function listUncategorisedDocuments(
  limit: number
): Promise<UncategorisedDocument[]> {
  const rows = await sql`
    SELECT id, name, markdown_url
    FROM uploads
    WHERE category IS NULL AND category_raw IS NULL AND markdown_url IS NOT NULL
    ORDER BY uploaded_at DESC
    LIMIT ${limit}
  `;
  return rows.map((row) => ({
    id: row.id as string,
    name: row.name as string,
    markdownUrl: (row.markdown_url as string | null) ?? null,
  }));
}
