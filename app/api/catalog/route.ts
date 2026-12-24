import { addressFor, slugFromHost } from "@/lib/platform/church-host";
import { type NextRequest, NextResponse } from "next/server";

// Superseded by /api/catalogs — kept for route resolution
export async function GET(req: NextRequest) {
  // The middleware has matched the host to a church wherever they have hosts.
  const base = addressFor(
    slugFromHost(req.headers) ?? "",
    process.env.NEXTAUTH_URL ?? "http://localhost:3000",
  );
  return NextResponse.redirect(new URL("/api/catalogs", base));
}
