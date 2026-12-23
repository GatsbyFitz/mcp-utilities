// ---------------------------------------------------------------------------
// Which publishers an unauthenticated `request_document` may ingest from.
//
// `request_document` normally stores a URL it will never fetch — that is the
// whole contract (see app/mcp/tools/request-document.ts). `autoIngest` is the
// narrow exception, and this file is the only thing that bounds it.
//
// **The allowlist is not overridable by a secret.** `submit_schedule` is gated
// on `MCP_INGEST_SECRET` and that is the right shape *there*, because the thing
// being authorised is "start a run from a URL I already trust". Here the
// question is a different one. `assertPublicHost` in lib/fetchDocument.ts
// already blocks the SSRF class on every redirect hop, so what is left is:
//
//   (a) public Blob storage as free arbitrary file hosting,
//   (b) unauthenticated spend — one Sonnet parse plus ~80 Haiku calls per
//       document, billed to our Anthropic account through BYOK,
//   (c) corpus poisoning: a planted PDF becoming a *cited regulatory source*
//       in answers this server gives with a citation attached.
//
// (c) is the one that matters, and a credential does not address it. A secret
// bounds *who* may ingest; only an allowlist bounds *what* may be ingested, and
// a leaked secret would hand over the whole corpus. So what may be fetched is a
// code-level decision, reviewable in a diff, not a runtime credential — there
// is deliberately no environment variable that extends this list.
//
// **AEMO is deliberately absent.** Measured against the deployment, same
// fetcher, same request shape, same minute, only the host differing:
//
//   https://www.aer.gov.au/-/media/files/<nonexistent>.xlsx
//     → "Source returned 404 Not Found"   (the origin answered)
//   https://www.aemo.com.au/-/media/files/<nonexistent>.xlsx
//     → "Source returned 403 Forbidden"   (Cloudflare WAF, in front of origin)
//
// The block is host-wide — static `/-/media/files/**.pdf` included, and an
// earlier 200 on robots.txt turned out to be edge cache (`cf-cache-status:
// BYPASS` on re-check returned 403). An AEMO entry here would therefore not
// grant a capability, it would convert "queued for a human who can fetch it"
// into "auto-ingest attempted and failed" on every AEMO request. Listing a
// host is a claim that this deployment can reach it; make that claim only from
// a measurement.
//
// **AEMC and the ACCC are absent for the same reason, measured the same way.**
// Both answer 403 to this deployment on a path that does not exist. On its own
// that proves nothing — a host is free to spell "missing" as 403 — so it was
// read a second way: both also answer 403 *at the site root*, from a second
// network. A live site refusing its own front page is a blanket block, not a
// missing-file convention. Without that second reading a 403 on one made-up
// path is not evidence in either direction, which is the trap the AEMO entry
// above fell into once already from the other side.
//
// **DCCEEW is the same warning pointing the other way.** It is listed below on
// a 404 measured from the deployment, and it does not connect at all from a
// development sandbox. Had the sandbox been read as evidence, a publisher this
// deployment can reach would have been refused on the strength of a network
// that is not the one doing the fetching. Measure from the deployment, and
// note that "a sandbox proves nothing" has a false-negative half as well as a
// false-positive one.
// ---------------------------------------------------------------------------

export interface Publisher {
  /** Exact, lower-case hostname. Not a suffix and not a pattern. */
  host: string;
  /** Who the host belongs to, for the refusal message. */
  name: string;
}

/**
 * Hosts an `autoIngest` request may be fetched from.
 *
 * Exact hostnames only, and the matching below is `===` rather than
 * `endsWith`: a suffix match on `aer.gov.au` would admit
 * `aer.gov.au.evil.com`, which is an attacker-registrable domain that reads
 * like the real one. `notaer.gov.au` is the same trick from the other side.
 */
export const AUTO_INGEST_PUBLISHERS: readonly Publisher[] = [
  // Measured reachable from this deployment (it answers 404 for a missing
  // file, which is an origin answering). The project runs in syd1 for exactly
  // this host's sake — see .claude/conventions/data-stores.md.
  { host: "www.aer.gov.au", name: "Australian Energy Regulator" },
  // The apex, which redirects to www. Every hop is re-validated and
  // re-checked by `fetchFollowingRedirects`, so following it costs nothing;
  // omitting it would refuse the form a person is most likely to paste.
  { host: "aer.gov.au", name: "Australian Energy Regulator" },
  // Essential Services Commission (Victoria). Measured reachable from this
  // deployment, apex included: 404 for a missing file, which is an origin
  // answering.
  //
  // This one closes a gap the AER's own data structurally cannot. Victorian
  // retail reports to the ESC rather than to the AER, which is exactly why
  // Victoria is absent from every AER retail schedule and why "National" in
  // `aer_performance` means the AER's own jurisdictions rather than the
  // country — see the note on NATIONAL in
  // .claude/conventions/data-stores.md. A question about Victorian retail has
  // no answer anywhere in the AER corpus; it has one here.
  { host: "www.esc.vic.gov.au", name: "Essential Services Commission (Victoria)" },
  { host: "esc.vic.gov.au", name: "Essential Services Commission (Victoria)" },
  // Department of Climate Change, Energy, the Environment and Water: energy
  // policy, and the statutory reviews the AER's instruments are made under.
  // Measured the same way, apex included.
  { host: "www.dcceew.gov.au", name: "Department of Climate Change, Energy, the Environment and Water" },
  { host: "dcceew.gov.au", name: "Department of Climate Change, Energy, the Environment and Water" },
];

/** The permitted hosts, for naming them in a refusal. */
export const AUTO_INGEST_HOSTS: readonly string[] = AUTO_INGEST_PUBLISHERS.map((p) => p.host);

const BY_HOST = new Map(AUTO_INGEST_PUBLISHERS.map((p) => [p.host, p]));

/**
 * The publisher a URL belongs to, or null if it is not one this deployment
 * will fetch unattended.
 *
 * Returns null rather than throwing on a malformed URL: this is called on
 * model-supplied input on a public endpoint, and the caller's answer to "not
 * ingestable" is the same whether the URL was hostile, wrong, or absent.
 */
export function publisherForUrl(url: string): Publisher | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  // http:// is refused here as well as in `assertPublicHost`, so a plaintext
  // URL never reaches the fetcher on this path at all. A document fetched over
  // http can be swapped in flight, which for a cited regulatory source is the
  // poisoning case above with no attacker-owned host required.
  if (parsed.protocol !== "https:") return null;

  // `URL` lower-cases the host already; repeated so the rule does not depend
  // on that. A trailing-dot FQDN ("www.aer.gov.au.") is left unmatched on
  // purpose — it resolves the same but is not the spelling on the list, and
  // the cost of refusing it is a queued request rather than a wrong fetch.
  return BY_HOST.get(parsed.hostname.toLowerCase()) ?? null;
}

/** Whether `autoIngest` may fetch this URL without a human in the loop. */
export function isAutoIngestable(url: string): boolean {
  return publisherForUrl(url) !== null;
}
