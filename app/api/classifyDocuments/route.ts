import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { start } from "workflow/api";
import { listUncategorisedDocuments } from "@/lib/documentCategoriesStore";
import { reclassifyDocument } from "./workflow";

/**
 * POST /api/classifyDocuments — put a category on the documents ingested
 * before `uploads.category` existed.
 *
 * Additive, like `extractProcesses`: it writes two columns on a row that
 * already exists and touches no chunk, no figure and nothing in the graph, so
 * it is safe to run across the whole corpus without a re-ingest. And it never
 * opens a PDF — the Markdown is already in Blob — which is what makes running
 * it over every document affordable.
 *
 * `limit` bounds one invocation because this loops over documents and takes
 * the 300-second default; run it again for the next batch. A row that was
 * already classified and came back outside the vocabulary is not retried —
 * `listUncategorisedDocuments` excludes it, since paying again to reach the
 * same null is the one outcome worth avoiding.
 */
export async function POST(req: NextRequest) {
  const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET });
  if (!token) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const { limit } = (await req.json().catch(() => ({}))) as { limit?: number };
  const bound = Number.isFinite(limit) ? Math.min(Math.max(Number(limit), 1), 200) : 50;

  try {
    const rows = await listUncategorisedDocuments(bound);

    const runs = await Promise.all(
      rows.map(async (row) => {
        const run = await start(reclassifyDocument, [
          { id: row.id, fileName: row.name, markdownUrl: row.markdownUrl as string },
        ]);
        return { fileName: row.name, runId: run.runId };
      })
    );

    return NextResponse.json({ success: true, queued: runs.length, runs });
  } catch (error) {
    console.error("[classifyDocuments] POST failed:", error);
    return NextResponse.json(
      { success: false, error: "Failed to queue document classification" },
      { status: 500 }
    );
  }
}
