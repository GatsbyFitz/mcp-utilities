import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { readRunProgress } from "@/lib/runProgress";

// Guards against a client asking about an unbounded number of runs in one poll.
const MAX_RUN_IDS = 25;

// GET /api/uploadStatus?runId=…&runId=… — per-step progress for in-flight
// ingestions. Runs are queried live from the workflow runtime; nothing about
// them is persisted, so a run the runtime has forgotten reports as "unknown".
//
// The reading itself is `readRunProgress` in lib/runProgress.ts, shared with
// the `ingestion_status` MCP tool so the two cannot drift.
export async function GET(req: NextRequest) {
  const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET });
  if (!token) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const runIds = req.nextUrl.searchParams.getAll("runId").filter(Boolean);

  if (runIds.length === 0) {
    return NextResponse.json(
      { success: false, error: "At least one runId is required" },
      { status: 400 }
    );
  }

  if (runIds.length > MAX_RUN_IDS) {
    return NextResponse.json(
      { success: false, error: `At most ${MAX_RUN_IDS} runIds may be requested` },
      { status: 400 }
    );
  }

  try {
    const runs = await Promise.all(runIds.map(readRunProgress));
    return NextResponse.json({ success: true, runs });
  } catch (error) {
    console.error("[uploadStatus] GET failed:", error);
    return NextResponse.json(
      { success: false, error: "Failed to fetch ingestion status" },
      { status: 500 }
    );
  }
}
