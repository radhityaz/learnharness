import { antigravityResponse } from "@/src/server";

/** Installation status and the cached model list; never signs in to agy. */
export async function GET(request: Request) {
	return antigravityResponse(request);
}

/** Re-reads Antigravity's model list from agy and caches it. */
export async function POST(request: Request) {
	return antigravityResponse(request);
}
