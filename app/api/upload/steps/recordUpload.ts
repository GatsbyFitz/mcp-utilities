import { sql } from "@/lib/db";
import { clearIngestionRun } from "@/lib/ingestionRuns";
import {
  isMissingSourceUrlColumn,
  MISSING_SOURCE_URL_MESSAGE,
} from "@/lib/documentRequests";
import { setDocumentCategory } from "@/lib/documentCategoriesStore";
import { v4 as uuidv4 } from "uuid";

// ---------------------------------------------------------------------------
// Step 4: Record the upload in Postgres
// ---------------------------------------------------------------------------
// The PDF is uploaded to Blob by the browser before ingestion starts, so the
// workflow receives a reference to it rather than the bytes themselves.
export interface IngestInput {
  fileName: string;
  sizeBytes: number;
  blob: BlobInfo;
  /**
   * Where the PDF was fetched from, when the server fetched it. Absent for a
   * browser upload, which has no URL — the file came off someone's disk.
   *
   * Recorded so an unattended re-ingest of the same URL can be refused before
   * anything is fetched; see db/uploads_source_url.sql for why the file name
   * cannot answer that.
   */
  sourceUrl?: string | null;
}

export interface BlobInfo {
  url: string;
  downloadUrl: string;
  pathname: string;
}

// Takes the name and size directly rather than the whole IngestInput: the PDF
// bytes on that object are unused here, and a step's arguments are serialized
// into the workflow journal, so passing them would persist the entire document
// a second time for a step that only writes a row.
export async function recordUpload(
  fileName: string,
  sizeBytes: number,
  blob: BlobInfo,
  chunkCount: number,
  markdownUrl: string,
  // Defaulted rather than required: a browser upload has no source URL, and a
  // run resumed from a journal written before this parameter existed replays
  // without it.
  sourceUrl: string | null = null,
  // Additive, and defaulted for the same reason as sourceUrl: a journal written
  // before these existed replays without them. Written by a separate UPDATE
  // below rather than widened into the INSERTs — see setDocumentCategory for
  // why, and for why a missing column costs the category and nothing else.
  category: string | null = null,
  categoryRaw: string | null = null
) {
  "use step";

  const id = uuidv4();

  if (sourceUrl === null) {
    // The common path, left exactly as it was: a browser upload has nothing to
    // record here, so it never touches a column that may not exist yet.
    await sql`
      INSERT INTO uploads (id, name, chunks, size_bytes, uploaded_at, blob_url, blob_download_url, blob_path, markdown_url)
      VALUES (
        ${id}, ${fileName}, ${chunkCount}, ${sizeBytes},
        NOW(), ${blob.url}, ${blob.downloadUrl}, ${blob.pathname}, ${markdownUrl}
      )
    `;
  } else {
    try {
      await sql`
        INSERT INTO uploads (id, name, chunks, size_bytes, uploaded_at, blob_url, blob_download_url, blob_path, markdown_url, source_url)
        VALUES (
          ${id}, ${fileName}, ${chunkCount}, ${sizeBytes},
          NOW(), ${blob.url}, ${blob.downloadUrl}, ${blob.pathname}, ${markdownUrl}, ${sourceUrl}
        )
      `;
    } catch (error) {
      // The column is created by hand like everything else here, so a
      // deployment that has not run the migration must still finish an
      // ingestion that has already paid for the parse, the embeddings and the
      // graph. It loses the provenance, which is why the warning names the
      // file to run. A failed INSERT writes nothing, so the retry below cannot
      // produce a second row.
      if (!isMissingSourceUrlColumn(error)) throw error;
      console.warn(
        `[recordUpload] ${MISSING_SOURCE_URL_MESSAGE} ` +
          `Recording ${fileName} without the URL it was fetched from.`
      );
      await sql`
        INSERT INTO uploads (id, name, chunks, size_bytes, uploaded_at, blob_url, blob_download_url, blob_path, markdown_url)
        VALUES (
          ${id}, ${fileName}, ${chunkCount}, ${sizeBytes},
          NOW(), ${blob.url}, ${blob.downloadUrl}, ${blob.pathname}, ${markdownUrl}
        )
      `;
    }
  }

  // After the row exists, never before: the category is worth having and is
  // never worth the row. It swallows a missing column by design.
  if (category !== null || categoryRaw !== null) {
    await setDocumentCategory(id, category, categoryRaw);
  }

  // The document has landed, so it is no longer an ingestion needing
  // finalisation. Best-effort on purpose: this runs after the insert above, and
  // throwing now would retry the whole step and write a second `uploads` row.
  // A row left behind is not load-bearing — `listIncompleteIngestions` excludes
  // anything present in `uploads` for exactly this case.
  try {
    await clearIngestionRun(fileName);
  } catch (error) {
    console.warn(`[recordUpload] could not clear ingestion_runs for ${fileName}:`, error);
  }
}

// Re-embedding reuses the existing uploads row (same blob, same file) rather
// than inserting a new one, since recordUpload has no upsert path. markdownUrl
// is only ever set here for a legacy row that had none yet (self-heal); a
// row that already had one keeps pointing at the same persisted markdown.
export async function updateUploadAfterReembed(
  id: string,
  chunkCount: number,
  markdownUrl: string
) {
  "use step";

  await sql`UPDATE uploads SET chunks = ${chunkCount}, markdown_url = ${markdownUrl} WHERE id = ${id}`;
}

 
// Re-extracting the graph touches no chunks, so it must not write `chunks` —
// that column belongs to whatever last embedded the document. This exists only
// to self-heal a legacy row that had no markdown_url and had to regenerate it.
export async function recordMarkdownUrl(id: string, markdownUrl: string) {
  "use step";

  await sql`UPDATE uploads SET markdown_url = ${markdownUrl} WHERE id = ${id}`;
}
