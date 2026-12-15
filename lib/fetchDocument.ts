import { lookup } from "node:dns/promises";
import { put } from "@vercel/blob";
import { redact } from "./redact";
import {
  ALLOWED_SPREADSHEET_CONTENT_TYPES,
  ALLOWED_UPLOAD_CONTENT_TYPES,
  MAX_UPLOAD_BYTES,
  schedulePathname,
  uploadPathname,
  type UploadedFile,
} from "./upload";

// ---------------------------------------------------------------------------
// Fetching an approved document by URL.
//
// The URL originates from `request_document`, which any MCP client can call
// without authenticating. A signed-in human has to approve it before anything
// is fetched, but "an authenticated user pressed a button" does not make a
// server-side fetch of an attacker-chosen URL safe: the request leaves from
// inside the deployment, where it can reach link-local metadata endpoints and
// anything else not exposed to the internet. So every hop is validated, not
// just the one that was typed in.
// ---------------------------------------------------------------------------

/** A refusal the operator should see, as opposed to an internal failure. */
export class DocumentFetchError extends Error {
  // Set explicitly because a subclass does not get one: an `extends Error`
  // with no constructor reports `name === "Error"`, so a log line, a serialised
  // error and the shape check in `refusalIn` below all lose the one word that
  // says this was a refusal rather than a bug.
  override name = "DocumentFetchError";
}

/** Longest stored/returned failure description. */
const MAX_DETAIL_LENGTH = 300;

function clampDetail(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_DETAIL_LENGTH ? `${flat.slice(0, MAX_DETAIL_LENGTH - 1)}\u2026` : flat;
}

/**
 * The `DocumentFetchError` in an error's cause chain, if there is one.
 *
 * A refusal on this path is frequently *wrapped* rather than thrown, so an
 * `instanceof` test on the top-level error is not enough. `cappedStream`
 * errors the stream with a `DocumentFetchError` and `put` then rejects with an
 * error of its own carrying that as `cause` — which means the single most
 * informative failure here, a document over the size cap, was being recorded
 * as the generic "could not fetch" sentence. Shape is accepted alongside
 * identity for the reason `asNotionError` accepts it: two copies of this
 * module in one bundle would silently break an `instanceof`, and the symptom
 * would be exactly the blindness this exists to remove.
 */
function refusalIn(error: unknown): Error | null {
  let seen = 0;
  for (let e: unknown = error; e instanceof Error && seen < 5; e = e.cause, seen++) {
    if (e instanceof DocumentFetchError || e.name === "DocumentFetchError") return e;
  }
  return null;
}

/** True when a failure is a refusal — the expected outcome, not a bug. */
export function isFetchRefusal(error: unknown): boolean {
  return refusalIn(error) !== null;
}

/** First `code` on the error or its causes — undici hangs it on the cause. */
function codeIn(error: unknown): string | null {
  let seen = 0;
  for (let e: unknown = error; e instanceof Error && seen < 5; e = e.cause, seen++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && code) return code;
  }
  return null;
}

/**
 * One sentence saying why a fetch did not produce a document.
 *
 * Every caller stores this in a `status_detail` column and hands it back to
 * whoever asked, so the three of them must not each invent their own wording:
 * `POST /api/documentRequests`, `POST /api/scheduleRequests` and
 * `request_document`'s unattended path all describe the same failures.
 *
 * **The reader is not necessarily signed in.** `ingestion_status` serves
 * `status_detail` over the public `/mcp` endpoint, which is a weaker premise
 * than the one `describeSyncError` reasons from, so quoted text is redacted
 * *and* length-clamped here rather than only redacted. What is quoted is worth
 * the exposure: every throw site above names a status code, a host, a hop
 * timeout or a byte cap, and those are the facts that tell a caller whether to
 * stop retrying — which is the whole point of `request_document` reporting a
 * refusal instead of swallowing it.
 *
 * An unexpected failure is described by stage, name and code rather than
 * quoted at length, and points at the logs for the rest. In practice there is
 * only one: `put`, the sole call after the source has answered.
 */
export function describeFetchFailure(error: unknown): string {
  const refusal = refusalIn(error);
  if (refusal) return clampDetail(redact(refusal.message));

  const name = error instanceof Error && error.name !== "Error" ? error.name : null;
  const code = codeIn(error);
  const label = [name, code].filter(Boolean).join(" ");
  const message = error instanceof Error ? error.message : String(error);
  return clampDetail(
    "The source answered but the download did not finish" +
      (label ? ` (${label})` : "") +
      (message ? `: ${redact(message)}` : ".") +
      " This is not a refusal by the source — the deployment logs carry the rest."
  );
}

/**
 * What a fetched file is allowed to be, and where it lands.
 *
 * The three travel together on purpose. The PDF allowlist gates the document
 * pipeline; admitting a spreadsheet to it would not be refused here but would
 * fail deep inside `createMarkdown`, and a PDF dropped into `schedules/` would
 * reach a parser that cannot open it. Each caller names the kind it means.
 */
export interface DocumentKind {
  /** Completes "Expected a PDF but the source returned …". */
  label: string;
  /** Content types the source may declare. */
  contentTypes: readonly string[];
  /** Lower-case, dotted. The first is the default when a name has none. */
  extensions: readonly string[];
  /** Where in Blob it is stored. */
  pathname: (fileName: string) => string;
  /**
   * What Blob records it as. Derived from the name rather than echoed from the
   * source, which is the header that was just checked and is advisory anyway.
   */
  contentTypeFor: (fileName: string) => string;
}

export const PDF_KIND: DocumentKind = {
  label: "a PDF",
  contentTypes: ALLOWED_UPLOAD_CONTENT_TYPES,
  extensions: [".pdf"],
  pathname: uploadPathname,
  contentTypeFor: () => "application/pdf",
};

export const SPREADSHEET_KIND: DocumentKind = {
  label: "a spreadsheet",
  contentTypes: ALLOWED_SPREADSHEET_CONTENT_TYPES,
  // `.xlsm` because the AER ships it: Q3 2024-25 was published macro-enabled
  // while the quarters either side of it were not.
  extensions: [".xlsx", ".xlsm"],
  pathname: schedulePathname,
  contentTypeFor: (fileName) =>
    fileName.toLowerCase().endsWith(".xlsm")
      ? ALLOWED_SPREADSHEET_CONTENT_TYPES[1]
      : ALLOWED_SPREADSHEET_CONTENT_TYPES[0],
};

/** The bare media type, without parameters or case. */
export function declaredContentType(header: string | null | undefined): string {
  return (header ?? "").split(";")[0].trim().toLowerCase();
}

/**
 * Whether a source's declared content type is one this kind will accept.
 *
 * Pure and exported so the rule can be checked offline, which is how the bug
 * it now encodes was found — by a real fetch failing, not by a test.
 *
 * **Compared case-insensitively**, and that is the fix rather than a nicety.
 * `ALLOWED_SPREADSHEET_CONTENT_TYPES` holds the canonical IANA spelling
 * `application/vnd.ms-excel.sheet.macroEnabled.12`, with a capital E, which is
 * what the Blob token route must advertise. The AER's own server sends
 * `application/vnd.ms-excel.sheet.macroenabled.12`, all lower case. The
 * incoming header was already being lowercased before an `includes()` against
 * the mixed-case list, so the two could never match and every `.xlsm` workbook
 * was refused — while the code carried a comment explaining that `.xlsm` is
 * supported *because the AER ships it*. RFC 2045 makes media types
 * case-insensitive, so matching that way is simply correct.
 */
export function contentTypeAllowed(
  kind: DocumentKind,
  contentType: string,
  fileName: string
): boolean {
  if (kind.contentTypes.some((allowed) => allowed.toLowerCase() === contentType)) return true;

  // Plenty of document servers send octet-stream for a real document. Accept
  // it only when the name agrees; anything else is refused rather than guessed
  // at.
  return (
    contentType === "application/octet-stream" &&
    kind.extensions.some((ext) => fileName.toLowerCase().endsWith(ext))
  );
}

const MAX_REDIRECTS = 5;

/**
 * Address ranges a fetch must never reach. Checked against the *resolved*
 * addresses, not the hostname — a name under an attacker's control can point
 * anywhere, and can point somewhere different on the second lookup.
 */
function isBlockedAddress(address: string, family: number): boolean {
  if (family === 6) {
    const ip = address.toLowerCase();
    // IPv4-mapped addresses smuggle a v4 address through a v6 check, and the
    // resolver hands them back in hex (::ffff:7f00:1), not the dotted form
    // (::ffff:127.0.0.1) they are usually written in. Handle both, and refuse
    // any mapped form that does not parse rather than letting it through.
    const mapped = ip.match(/^::ffff:(.+)$/);
    if (mapped) {
      const rest = mapped[1];
      if (rest.includes(".")) return isBlockedAddress(rest, 4);
      const groups = rest.split(":");
      if (groups.length !== 2) return true;
      const high = Number.parseInt(groups[0], 16);
      const low = Number.parseInt(groups[1], 16);
      if (!Number.isFinite(high) || !Number.isFinite(low)) return true;
      return isBlockedAddress(
        `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`,
        4
      );
    }
    if (ip === "::1" || ip === "::") return true;
    if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true; // unique-local fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true; // link-local fe80::/10
    return false;
  }

  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true; // unparseable is not provably safe
  }
  const [a, b] = parts;
  if (a === 0) return true; // "this network"
  if (a === 10) return true; // private
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast and reserved
  return false;
}

async function assertPublicHost(url: URL): Promise<void> {
  if (url.protocol !== "https:") {
    throw new DocumentFetchError("Only https:// URLs can be fetched");
  }
  // URL.hostname keeps the brackets on an IPv6 literal ("[::1]"), which no
  // resolver accepts — so the lookup would fail and the address check below
  // would never run. Strip them, so a literal is judged by the same rules as
  // a resolved name rather than blocked by accident.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new DocumentFetchError(`Could not resolve ${host}`);
  }
  if (addresses.length === 0) {
    throw new DocumentFetchError(`Could not resolve ${host}`);
  }
  // Every address must be public: one private answer among several is enough
  // to make the request unsafe, since we do not choose which one is dialled.
  for (const { address, family } of addresses) {
    if (isBlockedAddress(address, family)) {
      throw new DocumentFetchError(
        `${host} resolves to a non-public address and will not be fetched`
      );
    }
  }
}

/**
 * How long one hop may take before it is abandoned.
 *
 * There was no timeout here, and a host that accepts a connection and then
 * never answers is not hypothetical: `aer.gov.au` does exactly that to a
 * request from a US region, and the first attempt at an authorised ingest
 * burned the function's entire 300-second budget before reporting the
 * uselessly bare `fetch failed`.
 *
 * Generous rather than tight, because these are multi-megabyte workbooks on a
 * slow government host and a real transfer must not be cut off — this is a cap
 * on *silence*, not on the download. `AbortSignal.timeout` resets per hop,
 * which is what we want: five redirects each taking a while is fine, one hop
 * hanging is not.
 */
const HOP_TIMEOUT_MS = 60_000;

/**
 * Redirects are followed by hand so each hop can be re-validated. `fetch`'s
 * automatic following would validate only the first URL and then happily
 * chase a 302 into the private network.
 */
async function fetchFollowingRedirects(startUrl: string): Promise<Response> {
  let url = new URL(startUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHost(url);

    let res: Response;
    try {
      res = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(HOP_TIMEOUT_MS),
      });
    } catch (error) {
      // Said in words rather than passed through. A bare `fetch failed` with a
      // `read ETIMEDOUT` cause is what a blocked or silent host produces, and
      // it is indistinguishable from a wrong URL unless it is named — which
      // cost a diagnosis the first time it happened.
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : null;
      const code = cause && "code" in cause ? String((cause as { code?: unknown }).code) : null;
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new DocumentFetchError(
          `${url.host} accepted the connection but sent nothing for ` +
            `${HOP_TIMEOUT_MS / 1000}s. The host is reachable but not answering this ` +
            `deployment — some sites refuse traffic by region.`
        );
      }
      throw new DocumentFetchError(
        `Could not connect to ${url.host}` +
          (code ? ` (${code})` : "") +
          `. The host may be refusing traffic from this deployment's region.`
      );
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new DocumentFetchError(`Redirect with no location from ${url.host}`);
      url = new URL(location, url);
      continue;
    }
    if (!res.ok) {
      throw new DocumentFetchError(`Source returned ${res.status} ${res.statusText}`);
    }
    return res;
  }
  throw new DocumentFetchError(`More than ${MAX_REDIRECTS} redirects`);
}

/** Aborts the transfer the moment it exceeds the cap, rather than after. */
function cappedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number
): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) {
          controller.error(
            new DocumentFetchError(
              `Document exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit`
            )
          );
          return;
        }
        controller.enqueue(chunk);
      },
    })
  );
}

/** Last path segment of the URL, as a starting point for the stored name. */
export function fileNameFromUrl(
  rawUrl: string,
  fallback: string,
  kind: DocumentKind = PDF_KIND
): string {
  const hasExtension = (name: string) =>
    kind.extensions.some((ext) => name.toLowerCase().endsWith(ext));

  try {
    const name = decodeURIComponent(new URL(rawUrl).pathname.split("/").filter(Boolean).pop() ?? "");
    if (hasExtension(name)) return name;
  } catch {
    /* fall through to the caller's title */
  }
  const base = fallback.trim().replace(/[\\/]+/g, "-") || "document";
  return hasExtension(base) ? base : `${base}${kind.extensions[0]}`;
}

/**
 * Streams a file from `url` into Blob storage and returns it in the same shape
 * a browser upload produces, so the caller can start a workflow with it
 * exactly as `POST /api/upload` does.
 *
 * One fetcher for every kind, deliberately. Everything above this line — the
 * resolved-address checks, the hand-followed redirects, the cap that aborts
 * mid-transfer — is what a second fetcher would quietly do without.
 *
 * `maxBytes` defaults to `MAX_UPLOAD_BYTES` (500 MB), which is what the Blob
 * store will hold — not what the pipeline downstream can process. A caller
 * with a tighter ceiling passes it here rather than growing a second fetcher
 * for the same reason `DocumentKind` is a parameter: add a bound, never a
 * fetcher. `request_document`'s unattended path passes the parse ceiling,
 * because with no human watching, a PDF too large for `MARKDOWN_MODEL` would
 * otherwise transfer in full, write to Blob, start a workflow and only then
 * die as a `FatalError` inside `createMarkdown`.
 *
 * Both bounds honour it: the declared `content-length`, which refuses before a
 * byte moves when the source is honest about the size, and `cappedStream`,
 * which is what actually enforces it when the source is chunked or lying.
 */
export async function downloadToBlob(
  url: string,
  fileName: string,
  kind: DocumentKind,
  maxBytes: number = MAX_UPLOAD_BYTES
): Promise<UploadedFile> {
  const res = await fetchFollowingRedirects(url);

  const contentType = declaredContentType(res.headers.get("content-type"));
  if (!contentTypeAllowed(kind, contentType, fileName)) {
    throw new DocumentFetchError(
      `Expected ${kind.label} but the source returned "${contentType || "no content type"}"`
    );
  }

  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new DocumentFetchError(
      `Document is ${Math.round(declared / 1024 / 1024)} MB, over the ` +
        `${Math.round(maxBytes / 1024 / 1024)} MB limit`
    );
  }
  if (!res.body) throw new DocumentFetchError("Source returned an empty response");

  const blob = await put(kind.pathname(fileName), cappedStream(res.body, maxBytes), {
    access: "public",
    addRandomSuffix: false,
    contentType: kind.contentTypeFor(fileName),
  });

  return {
    fileName,
    // Content-Length is advisory and absent on chunked responses; the uploads
    // row records 0 rather than a number that might be a lie.
    sizeBytes: Number.isFinite(declared) && declared > 0 ? declared : 0,
    url: blob.url,
    downloadUrl: blob.downloadUrl,
    pathname: blob.pathname,
  };
}

/** The PDF path, unchanged for its callers. */
export function downloadPdfToBlob(url: string, fileName: string): Promise<UploadedFile> {
  return downloadToBlob(url, fileName, PDF_KIND);
}
