// Which account pays for a model call, and what happens when nobody does.
//
// The gateway is the transport, not necessarily the payer. Two credentials can
// change that per request — an Anthropic key for `anthropic/…` models, and an
// AWS credential for the models the gateway serves **from Bedrock** — and the
// whole point of `gatewayByok` is that a call site names its model and never
// picks a provider. These checks pin the three properties that makes rest on:
//
//  1. **Bedrock is an endpoint, not a namespace.** `cohere/rerank-v3.5` is
//     served only from Bedrock; `google/…` is not on Bedrock at all. A prefix
//     test would be wrong in both directions, so membership is a set.
//  2. **Absence degrades, partial configuration warns.** No credential means
//     Vercel pays, which is a decision. A key pair with no region is a
//     deployment mistake that looks identical to it from the outside.
//  3. **A credential never rides along on another provider's call.**
//
// What this cannot check, and what no amount of local assertion would: BYOK
// does not get a request past an empty gateway balance. The gateway "requires
// a positive credit balance for all requests (including BYOK requests)" — its
// own words, measured as an HTTP 402 in ~36 ms.
//
// Pure: no network, no model, no credentials. Run: pnpm verify:byok
import {
  RERANK_MODEL,
  FIGURE_BOX_MODEL,
  bedrockByok,
  byokConfigWarning,
  byokProvider,
  gatewayByok,
  servedFromBedrock,
  warnIfByokMisconfigured,
} from "@/lib/models";
import { EMBEDDING_MODEL } from "@/lib/embedding";

let failures = 0;
const check = (label, ok, detail) => {
  if (ok) console.log(`  ok   ${label}`);
  else { failures++; console.error(`  FAIL ${label}${detail ? `\n    ${detail}` : ""}`); }
};

const CLAUDE = "anthropic/claude-sonnet-5-5";
const AWS_VARS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION", "BEDROCK_REGION"];
const saved = Object.fromEntries(AWS_VARS.map((k) => [k, process.env[k]]));
const restore = () => {
  for (const k of AWS_VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
};
const clear = () => { for (const k of AWS_VARS) delete process.env[k]; };

console.log("Which models Bedrock serves:");
{
  check("the rerank model is one", servedFromBedrock(RERANK_MODEL) === true);
  // The embedding model is the one that really is stuck on Google: moving it
  // is a re-index of two indexes this repo does not create, not a string.
  check("the embedding model is not", servedFromBedrock(EMBEDDING_MODEL) === false);
  check("the figure-box model is not", servedFromBedrock(FIGURE_BOX_MODEL) === false);
  check("and neither is a Claude model", servedFromBedrock(CLAUDE) === false);
}

console.log("\nWith no AWS credential set:");
{
  clear();
  check("the rerank call carries none",
    Object.keys(bedrockByok(RERANK_MODEL)).length === 0, JSON.stringify(bedrockByok(RERANK_MODEL)));
  check("and Vercel is reported as the payer", byokProvider(RERANK_MODEL) === null);
  // Absence is a decision and says nothing. This is the quiet case.
  check("with nothing to warn about", byokConfigWarning(RERANK_MODEL) === null);
}

console.log("\nWith a complete AWS credential:");
{
  clear();
  process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  process.env.BEDROCK_REGION = "us-east-1";
  const fragment = bedrockByok(RERANK_MODEL);
  const credentials = fragment.gateway?.byok?.bedrock;
  check("the fragment carries exactly one credential", credentials?.length === 1);
  check("with all three fields",
    credentials?.[0]?.accessKeyId === "AKIAEXAMPLE" &&
      credentials?.[0]?.secretAccessKey === "secret" &&
      credentials?.[0]?.region === "us-east-1");
  check("and Bedrock is reported as the payer", byokProvider(RERANK_MODEL) === "bedrock");
  check("nothing to warn about", byokConfigWarning(RERANK_MODEL) === null);

  // The credential must never ride along on a call to another provider.
  check("a Gemini call carries none",
    Object.keys(gatewayByok(FIGURE_BOX_MODEL)).length === 0,
    JSON.stringify(gatewayByok(FIGURE_BOX_MODEL)));
  check("and an embedding call carries none",
    Object.keys(gatewayByok(EMBEDDING_MODEL)).length === 0);
}

console.log("\nBEDROCK_REGION wins over AWS_REGION:");
{
  // Vercel's functions run on Lambda and the platform may set `AWS_REGION`
  // itself, which would otherwise decide where our Bedrock calls go by
  // accident. The explicit variable has to take precedence.
  clear();
  process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  process.env.AWS_REGION = "us-east-2";
  check("AWS_REGION alone is enough",
    bedrockByok(RERANK_MODEL).gateway?.byok?.bedrock?.[0]?.region === "us-east-2");
  process.env.BEDROCK_REGION = "us-east-1";
  check("and BEDROCK_REGION overrides it",
    bedrockByok(RERANK_MODEL).gateway?.byok?.bedrock?.[0]?.region === "us-east-1");
}

console.log("\nKeys with no region are a mistake, not a decision:");
{
  clear();
  process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  // Half a credential is not one the gateway can use — Bedrock is regional —
  // so it degrades to Vercel paying, exactly as absence does. That is why it
  // needs a warning: the two states are indistinguishable from the invoice.
  check("the call still goes out, billed to Vercel",
    Object.keys(bedrockByok(RERANK_MODEL)).length === 0);
  check("and byokProvider says so", byokProvider(RERANK_MODEL) === null);
  const warning = byokConfigWarning(RERANK_MODEL);
  check("but the warning names the missing variable",
    typeof warning === "string" && warning.includes("BEDROCK_REGION"), String(warning));
  check("and it is only about Bedrock-served models",
    byokConfigWarning(FIGURE_BOX_MODEL) === null);

  // Said once per process: the rerank runs on every query, and a warning
  // repeated a thousand times is read as noise rather than as a one-line fix.
  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => warned.push(args.join(" "));
  warnIfByokMisconfigured(RERANK_MODEL);
  warnIfByokMisconfigured(RERANK_MODEL);
  warnIfByokMisconfigured(RERANK_MODEL);
  console.warn = realWarn;
  check("warned exactly once across three calls", warned.length === 1, `${warned.length} time(s)`);
}

console.log("\nThe dispatcher picks the provider, so no call site does:");
{
  clear();
  process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  process.env.BEDROCK_REGION = "us-east-1";
  const anthropicSaved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-example";
  check("a Claude model gets the Anthropic credential",
    gatewayByok(CLAUDE).gateway?.byok?.anthropic?.[0]?.apiKey === "sk-ant-example");
  check("and never the AWS one",
    gatewayByok(CLAUDE).gateway?.byok?.bedrock === undefined);
  check("a Bedrock-served model gets the AWS credential",
    gatewayByok(RERANK_MODEL).gateway?.byok?.bedrock?.length === 1);
  check("and never the Anthropic one",
    gatewayByok(RERANK_MODEL).gateway?.byok?.anthropic === undefined);
  check("byokProvider names each", byokProvider(CLAUDE) === "anthropic" && byokProvider(RERANK_MODEL) === "bedrock");
  if (anthropicSaved === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = anthropicSaved;
}

restore();
console.log(failures === 0 ? "\nAll BYOK checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
