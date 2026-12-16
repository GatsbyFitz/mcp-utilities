/**
 * Strips token-shaped substrings from text that is about to be stored or
 * returned.
 *
 * This started as the backstop for `describeSyncError`, which quotes provider
 * error text on the argument that the only reader is a signed-in operator who
 * can already see the logs. It now has a second caller with a weaker premise:
 * `describeFetchFailure` writes into `document_requests.status_detail`, which
 * `ingestion_status` reads back over the *unauthenticated* `/mcp` endpoint.
 *
 * So for that caller this is not belt-and-braces, it is the control. Quoted
 * text is also length-clamped there, and the free-text half of an unexpected
 * failure is the part a reader is pointed at the logs for.
 */
export function redact(text: string): string {
  return text
    .replace(/\b(?:ntn|secret|sk|pk|ghp|xox[abprs])_[A-Za-z0-9_-]{8,}/gi, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer [redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]");
}
