import { createMcpHandler } from "mcp-handler";
import { registerAllTools } from "./tools";
import { registerAllPrompts } from "./prompts";
import { registerAllResources } from "./resources";
import { registerAllApps } from "./apps";

// ---------------------------------------------------------------------------
// This function has to run in Australia, and that is a project setting
// ---------------------------------------------------------------------------
// `submit_schedule` fetches an AER workbook from inside this deployment, and
// **aer.gov.au refuses US-region traffic**. Measured from Vercel sandboxes in
// two regions, same URL, same request: from `iad1`, curl exits 92 in 0.1s on
// both IPv4 and IPv6 — Akamai accepting the connection and killing the HTTP/2
// stream — and `fetch` reports `read ETIMEDOUT`; from `syd1`, 200 with the
// whole 1,040,321-byte workbook.
//
// The obvious fix was `export const preferredRegion = "syd1"` here. It does
// nothing: that option steers Edge functions, and a Node serverless function
// takes its region from the *project* on every plan below Enterprise. It was
// tried, deployed, and the response still came back
// `x-vercel-id: iad1::iad1::…` — the second field is the function region. The
// lesson is worth more than the line, so the line is gone and this is here.
//
// The lever is the project's `serverlessFunctionRegion`, now `syd1`. It is not
// visible from the code, which this repo generally dislikes (see
// `anthropicByok`), and this comment is the compensation: if AER fetches start
// timing out, check that setting first.
const baseHandler = createMcpHandler((server) => {
  registerAllTools(server);
  registerAllPrompts(server);
  registerAllResources(server);
  registerAllApps(server);
});

// ---------------------------------------------------------------------------
// `subscriptions/listen` is refused, and that is the whole hosting bill
// ---------------------------------------------------------------------------
// This server advertises `listChanged: true` on tools, prompts and resources
// — `McpServer` sets it automatically once anything is registered — which
// invites a modern-era client to open a `subscriptions/listen` stream. The SDK
// honours that by holding an SSE stream open, emitting `: keepalive` frames,
// and tearing it down only when the client disconnects.
//
// On a serverless function nothing disconnects first. The stream runs to the
// platform's wall clock and the invocation is killed at 300 seconds, so the
// runtime log is 100% errors: measured over 24 hours, 707 records, every one
// `Vercel Runtime Timeout Error: Task timed out after 300 seconds` on
// POST /mcp, and no other request path logging at all. That is ~59
// function-hours a day, and Fluid bills provisioned memory on wall-clock
// time an instance is alive rather than on CPU, which is why the bill looked
// like heavy traffic. Ordinary calls are not involved: `initialize` returns in
// 0.57s, `tools/list` in 1.4s, `tools/call` in 0.75s, all with a clean EOF.
//
// And every one of those streams delivers nothing. Registration happens once
// per invocation in `createMcpHandler` above and nothing in this server ever
// adds or removes a tool, prompt or resource at runtime, so there is no
// `listChanged` event to send — the stream is a 300-second no-op.
//
// So the stream is closed immediately instead, with the spec's own
// graceful-close result (`resultType: "complete"`) rather than an error: a
// client told its subscription *failed* may retry hard, while one told the
// subscription *completed* is seeing the documented end-of-stream signal. Cost
// per subscribe goes from 300s to about 200ms.
//
// This cannot be configured away. The SDK has `maxSubscriptions`, but
// `mcp-handler` constructs the SDK handler with a hard-coded
// `{ legacy: "stateless", onerror }` and forwards only `ServerOptions`, so the
// route is the only lever. Nor does dropping `listChanged` from the advertised
// capabilities help: a well-formed `subscriptions/listen` is served whatever
// the honoured filter set resolves to — verified against a deployed probe,
// which stayed open past 40s emitting keepalives with an empty
// `notifications: {}` acknowledgement.
//
// Modern-era requests must carry the method in an `Mcp-Method` header (the
// SDK rejects a body naming `subscriptions/listen` without it with a 400), so
// this costs one header read on the hot path and parses a body only on the
// path it is about to close.
const SUBSCRIPTION_LISTEN = "subscriptions/listen";

const encoder = new TextEncoder();

/** The spec's graceful-close result for `id`, as one SSE frame, then EOF. */
function completedSubscription(id: unknown): Response {
  const frame = `event: message\ndata: ${JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: {
      resultType: "complete",
      _meta: { "io.modelcontextprotocol/subscriptionId": id },
    },
  })}\n\n`;
  return new Response(encoder.encode(frame), {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-store",
    },
  });
}

async function handler(req: Request) {
  if (
    req.method === "POST" &&
    req.headers.get("mcp-method") === SUBSCRIPTION_LISTEN
  ) {
    let id: unknown = null;
    try {
      const body = await req.clone().json();
      if (body && typeof body === "object" && "id" in body) {
        id = (body as { id: unknown }).id;
      }
    } catch {
      // A body this route cannot parse is still a stream it will not hold
      // open; echoing a null id is better than a 300-second invocation.
    }
    return completedSubscription(id);
  }

  const response = await baseHandler(req);
  
  // Clone the response instead of converting to text
  const newResponse = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
  });
  
  // Copy headers except CSP
  for (const [key, value] of response.headers) {
    const lowerKey = key.toLowerCase();
    if (!lowerKey.includes("content-security-policy")) {
      newResponse.headers.set(key, value);
    }
  }
  
  return newResponse;
}

export { handler as GET, handler as POST, handler as DELETE };


