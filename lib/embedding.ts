import { google } from "@ai-sdk/google";
import type { GoogleEmbeddingModelOptions } from "@ai-sdk/google";

// ---------------------------------------------------------------------------
// One definition of the embedding model, shared by every side of retrieval.
//
// Document chunks, figures, entity names and both query paths must all embed
// with the same model at the same dimensionality, or vectors from one are
// being compared against vectors from another and retrieval degrades with no
// error anywhere. The Upstash index and the Neo4j `entity_names` index are
// both provisioned at these dimensions, so changing them is a re-index, not a
// config tweak.
// ---------------------------------------------------------------------------

/**
 * Routed through AI Gateway, like every other model in this repo, so spend and
 * traces stay in one place.
 *
 * Note this is `gemini-embedding-2`, not `gemini-embedding-2-preview` — the
 * provider's multimodal example uses the preview id, and copying it here would
 * put figures in a different space from the text chunks they are ranked
 * against.
 */
export const EMBEDDING_MODEL = "google/gemini-embedding-2";

/** Must match the Upstash index and the Neo4j `entity_names` index. */
export const EMBEDDING_DIMENSIONS = 1536;

/**
 * Which side of the asymmetric convention a call is on.
 *
 * `null` is a third state rather than a missing argument, and it is deliberate:
 * two writers in this repo embed with no task type at all, and the only way to
 * tell "nobody decided" from "decided not to" was to read the diff that
 * introduced them. Naming it makes the omission a visible argument instead of
 * an absent key.
 */
export type EmbeddingTaskType = GoogleEmbeddingModelOptions["taskType"] | null;

/** Everything a caller may add on top; the two keys this helper owns are its own. */
type ExtraEmbeddingOptions = Omit<
  GoogleEmbeddingModelOptions,
  "outputDimensionality" | "taskType"
>;

/**
 * The provider options every embedding call passes, in one place.
 *
 * This existed as a hand-written `{ google: { outputDimensionality, taskType } }`
 * literal at twelve call sites, which made two different things hard. The
 * dimensionality had to agree at all twelve or vectors from one writer are
 * being compared against vectors from another — the failure the constant above
 * exists to prevent, reintroduced once per copy. And the provider's name was
 * spelled into every one of them, so moving the embedding model to a provider
 * that names these options differently (Bedrock serves `cohere/embed-v4.0` at
 * this dimensionality) was twelve edits that all had to agree, rather than one.
 *
 * It deliberately does **not** choose the task type. That is the asymmetric
 * half of the convention — documents embed as `RETRIEVAL_DOCUMENT`, queries as
 * `RETRIEVAL_QUERY` — and which side a call is on is a property of the call,
 * not of the model. A default here would silently supply the wrong one for the
 * next writer that forgets.
 */
export function embeddingOptions(
  taskType: EmbeddingTaskType,
  extra?: ExtraEmbeddingOptions
): { google: GoogleEmbeddingModelOptions } {
  return {
    google: {
      outputDimensionality: EMBEDDING_DIMENSIONS,
      ...(taskType ? { taskType } : {}),
      ...extra,
    },
  };
}

/**
 * The model to use for embeddings that carry an image.
 *
 * Defaults to the gateway like everything else. The provider's own multimodal
 * example calls `google.embedding(...)` directly, and it is not confirmed that
 * the gateway relays `providerOptions.google.content` — if it does not, the
 * call still succeeds and still returns a vector, just one that never saw the
 * image (see scripts/verify-multimodal-embedding.mjs).
 *
 * Setting GOOGLE_GENERATIVE_AI_API_KEY switches this one call to the direct
 * provider, which removes that hop entirely. It is a remedy to reach for if
 * the verification script reports the option is being dropped — not something
 * to set speculatively, since it moves this spend off the gateway.
 */
export function multimodalEmbeddingModel() {
  return process.env.GOOGLE_GENERATIVE_AI_API_KEY
    ? google.embedding(EMBEDDING_MODEL.replace(/^google\//, ""))
    : EMBEDDING_MODEL;
}
