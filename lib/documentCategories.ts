// ---------------------------------------------------------------------------
// What kind of document this is — a closed vocabulary, six entries, no more
// ---------------------------------------------------------------------------
// The corpus is a mixture: market procedures, legal instruments, enforcement
// reports, quarterly statistics, technical specifications and how-to guides,
// all of which answer different questions and none of which announce which
// they are. "Show me the rules" and "show me what was published about last
// quarter" are different requests that top-k similarity cannot tell apart,
// because the words in a rule and the words in a report about that rule are
// the same words.
//
// **Fixed, not free-form, and that is the whole design.** A model asked to
// name a document's kind will happily return "Regulatory Guidance",
// "Regulation/Guidance", "Rules & Regulation" and "regulatory rules" for four
// documents that belong together, and each spelling becomes its own bucket —
// the same fragmentation `canonicalMetric` and `lib/aerDimensions.ts` were
// written to prevent, in a column that is *meant* to be grouped on. A closed
// list makes the model choose rather than describe.
//
// Same discipline as the AER dimensions, for the same reason: `category` is a
// canonical key, `category_raw` is whatever the model actually said, and
// anything the vocabulary does not recognise is stored **null with the raw
// kept**. An unmapped value sitting in the canonical column would masquerade
// as one a filter could select on, and a filter that silently returns nothing
// is worse than a null that is visibly absent.
//
// Pure: no database, no model, no network. `pnpm verify:document-categories`.

/**
 * The six. Ordered roughly from "what the market does" to "how to do it",
 * which is the order the prompt shows them in.
 *
 * Six rather than a longer list because a vocabulary a model cannot hold in
 * mind at once is a vocabulary it guesses at, and because every entry has to
 * be a distinction someone would actually filter on. Adding a seventh is a
 * code change reviewed in a diff, deliberately — the same argument
 * `lib/publishers.ts` makes about its host list.
 */
export const DOCUMENT_CATEGORIES = [
  "market_operations",
  "regulation_and_rules",
  "compliance_and_enforcement",
  "annual_and_performance_reporting",
  "technical_standards",
  "guidance_and_procedures",
] as const;

export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

/** How a category is written for a person. */
export const CATEGORY_LABELS: Record<DocumentCategory, string> = {
  market_operations: "Market Operations",
  regulation_and_rules: "Regulation & Rules",
  compliance_and_enforcement: "Compliance & Enforcement",
  annual_and_performance_reporting: "Annual & Performance Reporting",
  technical_standards: "Technical Standards",
  guidance_and_procedures: "Guidance & Procedures",
};

/**
 * What each one covers, in the words the prompt uses.
 *
 * These are the whole of what the model is given to choose on, so they state
 * the *boundary* rather than the centre — the centre of each is obvious and
 * the edges are where a document gets filed wrongly.
 */
export const CATEGORY_DESCRIPTIONS: Record<DocumentCategory, string> = {
  market_operations:
    "How the market runs day to day: dispatch, bidding, settlement, metering, " +
    "registration, retail transfers, system security and emergency operation. " +
    "Choose this for a document about running or participating in the market, " +
    "rather than about the law that requires it.",
  regulation_and_rules:
    "The instruments themselves: rules, legislation, regulations, determinations, " +
    "rule-change decisions, licence conditions, access arrangements and binding " +
    "orders. Choose this when the document *is* the obligation, not an " +
    "explanation of one.",
  compliance_and_enforcement:
    "What a regulator did about a breach: enforcement actions, infringement " +
    "notices, penalties, undertakings, audits, compliance reviews and " +
    "investigation reports. Choose this when the subject is conduct and its " +
    "consequences.",
  annual_and_performance_reporting:
    "Periodic reporting of what happened: annual reports, state-of-the-market " +
    "reports, quarterly and retail performance statistics, market reviews and " +
    "data publications. Choose this when the document's purpose is to report " +
    "figures for a period.",
  technical_standards:
    "Specifications a system must meet: interface and data specifications, B2B " +
    "and API definitions, message schemas, build packs, test plans and " +
    "connection standards. Choose this when the audience is someone " +
    "implementing software or equipment.",
  guidance_and_procedures:
    "Explanatory and procedural material: guidelines, guides, procedures, " +
    "handbooks, fact sheets, information papers and consultation papers. " +
    "Choose this when the document explains or instructs rather than binds.",
};

/**
 * Normalise a label for lookup. Case, punctuation, `&`/`and`, and runs of
 * separators only — nothing that could change meaning, the same bar
 * `lib/aerDimensions.ts` sets for retailer and jurisdiction names.
 */
function normalise(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * Spellings that mean one of the six, beyond the keys and labels themselves.
 *
 * Kept short and **exact**, never a substring test. A substring match would
 * read "Regulation & Rules and Compliance & Enforcement" — a model hedging
 * between two — as a confident answer, which is precisely the case that must
 * come back null. The same argument `lib/publishers.ts` makes about
 * `aer.gov.au.evil.com`: an exact set is the only match that cannot be
 * widened by an input nobody chose.
 *
 * The entries here are the plural and shortened forms a person types, since
 * this function also serves anything filtering by hand, not only the model.
 */
const CATEGORY_ALIASES: Record<string, DocumentCategory> = {
  market_operation: "market_operations",
  operations: "market_operations",
  regulation: "regulation_and_rules",
  regulations: "regulation_and_rules",
  rules: "regulation_and_rules",
  regulation_and_rule: "regulation_and_rules",
  compliance: "compliance_and_enforcement",
  enforcement: "compliance_and_enforcement",
  compliance_and_enforcement_actions: "compliance_and_enforcement",
  annual_report: "annual_and_performance_reporting",
  annual_reports: "annual_and_performance_reporting",
  annual_reporting: "annual_and_performance_reporting",
  performance_reporting: "annual_and_performance_reporting",
  reporting: "annual_and_performance_reporting",
  technical_standard: "technical_standards",
  standards: "technical_standards",
  guidance: "guidance_and_procedures",
  procedures: "guidance_and_procedures",
  guidance_and_procedure: "guidance_and_procedures",
  guidelines: "guidance_and_procedures",
};

/** Every exact form that resolves, built once: the keys, the labels, the aliases. */
const CATEGORY_LOOKUP: ReadonlyMap<string, DocumentCategory> = new Map<string, DocumentCategory>([
  ...DOCUMENT_CATEGORIES.map((c) => [c, c] as const),
  ...DOCUMENT_CATEGORIES.map((c) => [normalise(CATEGORY_LABELS[c]), c] as const),
  ...Object.entries(CATEGORY_ALIASES).map(([k, v]) => [normalise(k), v] as const),
]);

/**
 * The canonical category for a label, or **null** for anything else.
 *
 * Null rather than a best guess, and rather than passing the raw string
 * through. The field exists to be grouped and filtered on, so a value nothing
 * else in the corpus shares is not a category — it is a document that could
 * not be classified, and saying so is the only answer that stays true when
 * someone later asks "show me everything in this category".
 */
export function canonicalCategory(raw: string | null | undefined): DocumentCategory | null {
  if (!raw) return null;
  return CATEGORY_LOOKUP.get(normalise(raw)) ?? null;
}

/** How to write a stored category for a person; raw text if it never resolved. */
export function categoryLabel(category: string | null | undefined): string | null {
  const canonical = canonicalCategory(category);
  return canonical ? CATEGORY_LABELS[canonical] : null;
}

/** The vocabulary as the prompt states it — one place, so the two cannot drift. */
export function categoryVocabulary(): string {
  return DOCUMENT_CATEGORIES.map(
    (c) => `- ${c} (${CATEGORY_LABELS[c]}): ${CATEGORY_DESCRIPTIONS[c]}`
  ).join("\n");
}
