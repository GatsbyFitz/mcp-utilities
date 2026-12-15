-- Add `source_url` to an existing uploads table.
--
-- There is no `db/uploads.sql`: that table predates this directory and already
-- exists in the provisioned Neon database. This file only adds a column to it,
-- so every statement is idempotent and it is safe to run more than once.
-- See .claude/conventions/data-stores.md — no table and no column in this repo
-- is created by application code.
--
-- Why it exists: `request_document`'s `autoIngest` path fetches and ingests
-- without a human in the loop, so "have we already got this one?" has to be
-- answerable before anything is fetched. Nothing in `uploads` could answer it.
-- The name cannot: chunk ids are built from the file name, and production
-- already carries two byte-identical pairs that a browser's download suffix
-- slipped past the name check —
--
--   frc-b2b-system-interface-definitions-v54-clean.pdf        (98 chunks,  0 figures)
--   frc-b2b-system-interface-definitions-v54-clean-3.pdf      (same bytes, 175 chunks, 60 figures)
--
-- — the same document, twice, under two names, with different chunk counts and
-- different figure counts from the same pipeline. And in the other direction a
-- publisher reissues the same basename under a different path between releases,
-- so a name is not an identity either way.
--
-- The real identity is `(url without the query, content hash)`. This is the
-- first half: the URL a document was actually fetched from. A content hash is
-- the fuller fix and is deliberately not attempted here — it would have to be
-- computed while streaming into Blob, which changes `downloadToBlob` for every
-- caller, and it answers a different question (two URLs serving one file)
-- than the one that bites first.
--
-- NOT a unique index, on purpose. A republished correction at the same URL is
-- a legitimate second ingest under a new name, and a unique index would refuse
-- it with a raw constraint error from inside a workflow step, where nothing
-- can explain it. The guard belongs in the tool, before the fetch, where it can
-- say which document already covers that URL.
--
-- NOTE for the rows already in the table: they keep a null `source_url` and
-- nothing can backfill it faithfully — the URL was never recorded, and
-- `blob_url` is where the bytes were put, not where they came from. A null is
-- therefore "we do not know", not "it came from nowhere", and the re-ingest
-- guard falls back to the file-name clash check for those, which is exactly
-- the status quo. A document re-fetched after this ships records its URL.
--
-- Also note a resumed run (`resumeIngest`) writes a null here: the resume
-- point is persisted in `ingestion_runs`, which has no column for it. A
-- resumed auto-ingest therefore loses its provenance and degrades to the name
-- check. Visible as a null rather than wrong.

ALTER TABLE uploads ADD COLUMN IF NOT EXISTS source_url TEXT;

-- "Which document came from this URL" — asked by the re-ingest guard before a
-- fetch, and by anyone auditing where a cited document actually came from.
-- Partial, because every row ingested before this column existed is null and
-- none of them can answer either question.
CREATE INDEX IF NOT EXISTS uploads_source_url_idx
  ON uploads (source_url)
  WHERE source_url IS NOT NULL;
