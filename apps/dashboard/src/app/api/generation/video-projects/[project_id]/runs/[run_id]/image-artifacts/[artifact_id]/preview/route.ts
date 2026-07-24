import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getTrustedUserId, unauthorizedResponse } from "@/shared/lib/auth";
import { getImageArtifactPreview } from "@/server/image-generation";
import { GenerationFoundationError } from "@/server/generation-runs";

const uuid = z.string().uuid();

export async function GET(
  request: NextRequest,
  {
    params,
  }: {
    params: Promise<{
      project_id: string;
      run_id: string;
      artifact_id: string;
    }>;
  },
) {
  try {
    const userId = getTrustedUserId(request);
    if (!userId) return unauthorizedResponse();
    const values = await params;
    const result = await getImageArtifactPreview(
      userId,
      uuid.parse(values.project_id),
      uuid.parse(values.run_id),
      uuid.parse(values.artifact_id),
    );
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    if (error instanceof GenerationFoundationError) {
      return NextResponse.json(
        { error: error.message, code: error.name },
        { status: error.status },
      );
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: "Invalid request", code: "VALIDATION_ERROR" },
        { status: 400 },
      );
    }
    console.error("[image-artifact preview] signing failed");
    return NextResponse.json(
      { error: "Preview is temporarily unavailable", code: "INTERNAL_ERROR" },
      { status: 500 },
    );
  }
}
