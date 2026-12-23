// One dimensionality, one provider name, twelve call sites.
//
// Every embedding written to Upstash or to the Neo4j `entity_names` index, and
// every query read back out of them, has to carry the same
// `outputDimensionality`. Both indexes are provisioned at that number and
// neither is created by this repo, so a call site that disagrees does not
// error — it writes a vector into a space nothing else occupies, and retrieval
// quietly gets worse. That number used to be hand-written into a
// `{ google: { … } }` literal at every one of those sites.
//
// These checks pin what `embeddingOptions` owns and what it deliberately does
// not:
//
//  1. **The dimension is not optional and not a default.** It is on every
//     result, whatever else the caller asked for.
//  2. **The task type is the caller's.** Documents embed as
//     RETRIEVAL_DOCUMENT, queries as RETRIEVAL_QUERY, and which side a call is
//     on is a property of the call. A default here would silently supply the
//     wrong one for the next writer that forgets, which is the asymmetry
//     failure the convention exists to prevent.
//  3. **`null` omits the key rather than sending it empty.** Two writers embed
//     with no task type at all, and `taskType: undefined` is a different
//     request from no `taskType` — it is the shape a provider may reject or
//     may read as a literal.
//  4. **Nothing outside lib/embedding.ts spells the option again.** This is
//     the regression that matters: the helper does not prevent a new call site
//     from hand-writing the literal, so the check is on the source, the same
//     argument `pnpm verify:aer-projection` makes about a column.
//
// Pure: no network, no model, no credentials. Run: pnpm verify:embedding-options
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { EMBEDDING_DIMENSIONS, embeddingOptions } from "@/lib/embedding";

let failures = 0;
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok   ${label}`);
  else { failures++; console.error(`  FAIL ${label}${detail ? `\n    ${detail}` : ""}`); }
};

console.log("\nThe dimension is on every call");
{
  const cases = ["RETRIEVAL_DOCUMENT", "RETRIEVAL_QUERY", null];
  check("whatever the task type",
    cases.every((t) => embeddingOptions(t).google.outputDimensionality === EMBEDDING_DIMENSIONS));
  check("and with extra options supplied",
    embeddingOptions("RETRIEVAL_DOCUMENT", { content: [[{ text: "x" }]] }).google
      .outputDimensionality === EMBEDDING_DIMENSIONS);
  check("it is 1536, the number both indexes are provisioned at",
    EMBEDDING_DIMENSIONS === 1536, `got ${EMBEDDING_DIMENSIONS}`);
}

console.log("\nThe task type is the caller's, both ways round");
{
  check("a document call carries RETRIEVAL_DOCUMENT",
    embeddingOptions("RETRIEVAL_DOCUMENT").google.taskType === "RETRIEVAL_DOCUMENT");
  check("a query call carries RETRIEVAL_QUERY",
    embeddingOptions("RETRIEVAL_QUERY").google.taskType === "RETRIEVAL_QUERY");
  check("they are not the same, which is the whole convention",
    embeddingOptions("RETRIEVAL_DOCUMENT").google.taskType !==
      embeddingOptions("RETRIEVAL_QUERY").google.taskType);
}

console.log("\nnull omits the key, rather than sending it empty");
{
  const g = embeddingOptions(null).google;
  check("the key is absent", !("taskType" in g), JSON.stringify(g));
  check("and nothing else was added either",
    Object.keys(g).join(",") === "outputDimensionality", Object.keys(g).join(","));
}

console.log("\nExtra options merge without displacing what the helper owns");
{
  const content = [[{ text: "a" }], [{ text: "b" }]];
  const g = embeddingOptions("RETRIEVAL_DOCUMENT", { content }).google;
  check("content survives intact", g.content === content);
  check("alongside both owned keys",
    g.outputDimensionality === EMBEDDING_DIMENSIONS && g.taskType === "RETRIEVAL_DOCUMENT");
}

console.log("\nNo call site spells the option itself");
{
  const roots = ["app", "lib", "components"];
  const offenders = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!/\.tsx?$/.test(path)) continue;
      if (path === join("lib", "embedding.ts")) continue;
      if (readFileSync(path, "utf8").includes("outputDimensionality")) offenders.push(path);
    }
  };
  roots.forEach(walk);
  check("outputDimensionality appears only in lib/embedding.ts",
    offenders.length === 0,
    offenders.length ? `also in: ${offenders.join(", ")}` : undefined);
}

console.log(failures === 0 ? "\nAll embedding-option checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
