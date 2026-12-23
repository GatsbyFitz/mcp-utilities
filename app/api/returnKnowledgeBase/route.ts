import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { sql } from "@/lib/db";
import { countsByDocument } from "@/lib/figureCounts";
import { categoryLabel } from "@/lib/documentCategories";
import { isMissingCategoryColumn } from "@/lib/documentCategoriesStore";


export async function GET(req: NextRequest) {
  const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET });
  if (!token) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  try {
    // Two spellings of one query, because `category` is added by
    // db/uploads_category.sql and nothing in this repo creates a column. A
    // missing column does not raise `relation ... does not exist`, so it needs
    // its own test — the same obligation `isMissingSourceUrlColumn` carries one
    // table over. Listing the documents is this route's job and must not stop
    // because a migration has not been run yet.
    let rows;
    try {
      rows = await sql`
        SELECT
          id,
          name,
          chunks,
          size_bytes,
          uploaded_at,
          blob_url,
          blob_download_url,
          blob_path,
          markdown_url,
          category,
          category_raw
        FROM uploads
        ORDER BY uploaded_at DESC
      `;
    } catch (error) {
      if (!isMissingCategoryColumn(error)) throw error;
      console.warn("[returnKnowledgeBase] uploads.category is absent; run db/uploads_category.sql");
      rows = await sql`
        SELECT
          id,
          name,
          chunks,
          size_bytes,
          uploaded_at,
          blob_url,
          blob_download_url,
          blob_path,
          markdown_url
        FROM uploads
        ORDER BY uploaded_at DESC
      `;
    }


    // Counted from the vector index, not stored on the row. A figure count is
    // a claim about the index, and one kept in Postgres would go stale the
    // moment an extraction partly failed or was re-run with fewer results.
    //
    // Failing to count must not fail the knowledge base: the table's job is to
    // list documents, and it should still do that when Upstash is unreachable.
    // `null` then means "not known", which the UI shows as such rather than
    // as zero — the difference between "no figures" and "could not ask".
    let figures: Map<string, number> | null = null;
    let processes: Map<string, number> | null = null;
    try {
      // One pass over the index yields both — they are distinguished by their
      // id namespace, not by separate scans.
      const counts = await countsByDocument();
      figures = counts.figures;
      processes = counts.processes;
    } catch (error) {
      console.warn("[returnKnowledgeBase] index counts unavailable:", error);
    }

    // Totals for the header strip. Derived from the rows already fetched and
    // the figure counts already read, so the summary costs no extra round trip
    // and cannot disagree with the table printed underneath it.
    //
    // `sizeBytes` is the PDF as uploaded — not the converted Markdown, which
    // lives in Blob and is not measured here. The label says so.
    const stats = {
      documents: rows.length,
      chunks: rows.reduce((total, row) => total + (Number(row.chunks) || 0), 0),
      pdfBytes: rows.reduce((total, row) => total + (Number(row.size_bytes) || 0), 0),
      // Null, not zero, when the index could not be counted — the same
      // distinction the per-row figure count makes.
      figures: figures
        ? rows.reduce((total, row) => total + (figures.get(row.name) ?? 0), 0)
        : null,
      processes: processes
        ? rows.reduce((total, row) => total + (processes.get(row.name) ?? 0), 0)
        : null,
    };

    return NextResponse.json({
      success: true,
      stats,
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        chunks: row.chunks,
        sizeBytes: row.size_bytes,
        uploadedAt: row.uploaded_at,
        blobUrl: row.blob_url ?? null,
        blobDownloadUrl: row.blob_download_url ?? null,
        blobPath: row.blob_path ?? null,
        // The converted Markdown, which is what figure extraction actually
        // reads — a document with no `[Figure:` markers in here can never
        // yield a figure, however many diagrams the PDF has. Exposed so that
        // is checkable without a blob listing.
        markdownUrl: row.markdown_url ?? null,
        // The canonical key and the label a person reads. `categoryRaw` is
        // carried as well, because a row with a raw string and a null
        // category is a document the model answered for in words the
        // vocabulary does not hold — which is the one state worth seeing.
        category: row.category ?? null,
        categoryLabel: categoryLabel(row.category ?? null),
        categoryRaw: row.category_raw ?? null,
        figures: figures ? (figures.get(row.name) ?? 0) : null,
        processes: processes ? (processes.get(row.name) ?? 0) : null,
      })),
    });
  } catch (error) {
    console.error("[returnKnowledgeBase] GET failed:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to fetch knowledge base records",
      },
      { status: 500 }
    );
  }
}