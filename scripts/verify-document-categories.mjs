/**
 * Pins the document-category vocabulary, which is the whole of what stops a
 * category column fragmenting the way a free-form string would.
 *
 * The failure this exists to prevent is the one `canonicalMetric` and
 * lib/aerDimensions.ts each pay for elsewhere: a model asked to name a
 * category answers "Regulatory Guidance" one document and "Regulation/
 * Guidance" the next, and a filter for either returns half the corpus with
 * nothing raised. So `canonicalCategory` accepts a closed set and returns
 * null for everything else, and null is a *visible* absence — the raw string
 * is kept beside it — where an unmapped value in the canonical column would
 * masquerade as one a query could select on.
 *
 * Two properties carry most of the weight and neither is obvious from the
 * code. Matching is **exact, never substring**: a substring test would read
 * "Regulation & Rules and Compliance & Enforcement" as a confident answer to
 * a question the model actually hedged, which is the `aer.gov.au.evil.com`
 * argument from lib/publishers.ts one domain over. And a label naming two
 * distinct categories resolves to null rather than to its first, for the
 * reason `canonicalFuel` refuses "Residential and Small Business": a hedge is
 * not a choice, and guessing is wrong on every document it touches.
 *
 * Offline. No database, no model, no network.
 */

import {
  DOCUMENT_CATEGORIES,
  CATEGORY_LABELS,
  CATEGORY_DESCRIPTIONS,
  canonicalCategory,
  categoryLabel,
  categoryVocabulary,
} from "../lib/documentCategories.ts";

let failures = 0;
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok   ${label}`);
  else {
    failures++;
    console.error(`  FAIL ${label}${detail ? `\n    ${detail}` : ""}`);
  }
};

console.log("\nThe vocabulary is closed and complete");
check("six categories", DOCUMENT_CATEGORIES.length === 6, DOCUMENT_CATEGORIES.join(", "));
check(
  "every key has a label",
  DOCUMENT_CATEGORIES.every((k) => typeof CATEGORY_LABELS[k] === "string" && CATEGORY_LABELS[k].length > 0)
);
check(
  "every key has a description",
  DOCUMENT_CATEGORIES.every(
    (k) => typeof CATEGORY_DESCRIPTIONS[k] === "string" && CATEGORY_DESCRIPTIONS[k].length > 0
  )
);
check(
  "no duplicate keys",
  new Set(DOCUMENT_CATEGORIES).size === DOCUMENT_CATEGORIES.length
);
check(
  "no duplicate labels",
  new Set(DOCUMENT_CATEGORIES.map((k) => CATEGORY_LABELS[k])).size === DOCUMENT_CATEGORIES.length
);

console.log("\nEvery key and label round-trips");
for (const key of DOCUMENT_CATEGORIES) {
  check(`${key} -> itself`, canonicalCategory(key) === key, String(canonicalCategory(key)));
  check(
    `"${CATEGORY_LABELS[key]}" -> ${key}`,
    canonicalCategory(CATEGORY_LABELS[key]) === key,
    String(canonicalCategory(CATEGORY_LABELS[key]))
  );
  check(`label(${key})`, categoryLabel(key) === CATEGORY_LABELS[key]);
}

console.log("\nNormalisation does not change meaning");
check('"Market Operations" (case)', canonicalCategory("market operations") === "market_operations");
check('"  Market Operations  " (whitespace)', canonicalCategory("  Market Operations  ") === "market_operations");
check('"Regulation and Rules" (& spelled out)', canonicalCategory("Regulation and Rules") === "regulation_and_rules");
check('"Regulation & Rules" (ampersand)', canonicalCategory("Regulation & Rules") === "regulation_and_rules");
check('"annual-and-performance-reporting" (hyphens)', canonicalCategory("annual-and-performance-reporting") === "annual_and_performance_reporting");

console.log("\nAliases reach the key a person would type");
check('"Regulations"', canonicalCategory("Regulations") === "regulation_and_rules");
check('"Rules"', canonicalCategory("Rules") === "regulation_and_rules");
check('"Annual Reports"', canonicalCategory("Annual Reports") === "annual_and_performance_reporting");
check('"Compliance"', canonicalCategory("Compliance") === "compliance_and_enforcement");
check('"Enforcement"', canonicalCategory("Enforcement") === "compliance_and_enforcement");
check('"Guidelines"', canonicalCategory("Guidelines") === "guidance_and_procedures");
check('"Standards"', canonicalCategory("Standards") === "technical_standards");

console.log("\nAnything else is null, and the raw string is what survives");
check("unknown word", canonicalCategory("Taxation") === null, String(canonicalCategory("Taxation")));
check("empty string", canonicalCategory("") === null);
check("whitespace only", canonicalCategory("   ") === null);
check("null", canonicalCategory(null) === null);
check("undefined", canonicalCategory(undefined) === null);
check("punctuation only", canonicalCategory("—") === null);

console.log("\nMatching is exact, never substring — a hedge is not a choice");
check(
  "two categories named at once",
  canonicalCategory("Regulation & Rules and Compliance & Enforcement") === null,
  String(canonicalCategory("Regulation & Rules and Compliance & Enforcement"))
);
check(
  "a key inside a sentence",
  canonicalCategory("This document is about market operations in the NEM") === null,
  String(canonicalCategory("This document is about market operations in the NEM"))
);
check(
  "a key with a suffix",
  canonicalCategory("market_operations_and_more") === null,
  String(canonicalCategory("market_operations_and_more"))
);
check(
  "a key with a prefix",
  canonicalCategory("not_market_operations") === null,
  String(canonicalCategory("not_market_operations"))
);

console.log("\ncategoryLabel reports absence rather than inventing one");
check("null in", categoryLabel(null) === null);
check("unknown in", categoryLabel("taxation") === null, String(categoryLabel("taxation")));

console.log("\ncategoryVocabulary() is one source for the prompt");
const vocabulary = categoryVocabulary();
check(
  "names every key",
  DOCUMENT_CATEGORIES.every((k) => vocabulary.includes(k)),
  vocabulary
);
check(
  "names every label",
  DOCUMENT_CATEGORIES.every((k) => vocabulary.includes(CATEGORY_LABELS[k]))
);
check(
  "names every description",
  DOCUMENT_CATEGORIES.every((k) => vocabulary.includes(CATEGORY_DESCRIPTIONS[k]))
);
check("one line per category", vocabulary.trim().split("\n").length === DOCUMENT_CATEGORIES.length);

console.log(
  failures === 0
    ? "\nAll document-category checks passed."
    : `\n${failures} document-category check(s) failed.`
);
process.exit(failures === 0 ? 0 : 1);
