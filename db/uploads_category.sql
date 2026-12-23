-- Add `category` and `category_raw` to an existing uploads table.
--
-- There is no `db/uploads.sql`: that table predates this directory and already
-- exists in the provisioned Neon database. This file only adds columns to it,
-- so every statement is idempotent and it is safe to run more than once.
-- See .claude/conventions/data-stores.md — no table and no column in this repo
-- is created by application code.
--
-- Why it exists: the corpus mixes rules, enforcement actions, quarterly
-- statistics, technical specifications and guidance, and retrieval cannot tell
-- them apart. The words in a rule and the words in a report about that rule are
-- the same words, so "show me the rules" and "show me what was published about
-- last quarter" return each other's documents. A category is the one thing
-- top-k similarity cannot derive from the text.
--
-- TWO columns, for the reason `metric`/`metric_raw` and `retailer`/`retailer_raw`
-- are two columns in aer_performance. `category` holds one of the six keys in
-- lib/documentCategories.ts and nothing else; `category_raw` holds whatever the
-- model actually said. A value the vocabulary does not recognise is stored as a
-- null `category` with the raw string kept — an unmapped value sitting in the
-- canonical column would masquerade as one a filter could select on, and a
-- filter that silently returns nothing is worse than a visibly absent null.
--
-- No CHECK constraint on `category`, deliberately. The vocabulary is a code
-- decision reviewed in a diff, and adding a seventh category would otherwise
-- mean a migration that has to land before the deploy that writes it, in a
-- repository where every migration is run by hand. The constraint that matters
-- is `canonicalCategory`, which runs before every write, including the
-- backfill's.
--
-- NOTE for the rows already in the table: they keep two nulls, and unlike
-- `source_url` this one IS backfillable — the Markdown each document parsed to
-- is already in Blob at `markdown_url`, so classifying an existing document
-- costs one small model call and never re-opens a PDF. That is what
-- POST /api/classifyDocuments is for. A row with a null `category` and a
-- non-null `category_raw` is a different state: it was classified and the
-- answer was outside the vocabulary, so the backfill skips it rather than
-- paying again to reach the same null.

ALTER TABLE uploads ADD COLUMN IF NOT EXISTS category TEXT;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS category_raw TEXT;

-- "Everything in this category", which is the only question these columns
-- exist to answer. Partial, because every row ingested before this column
-- existed is null until the backfill reaches it, and a null is not a category
-- anyone filters for.
CREATE INDEX IF NOT EXISTS uploads_category_idx
  ON uploads (category)
  WHERE category IS NOT NULL;
