"use client";

import React, { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import type { PublicImageArtifact } from "@scrimspec/shared-types";
import { Button } from "@/shared/components/ui/button";
import { generationV2Api } from "./api";

export function ImageArtifactPreview({
  projectId,
  runId,
  artifact,
  alt,
}: {
  projectId: string;
  runId: string;
  artifact: PublicImageArtifact;
  alt: string;
}) {
  const preview = useQuery({
    queryKey: ["image-artifact-preview", projectId, runId, artifact.id],
    queryFn: () =>
      generationV2Api.getImageArtifactPreview(projectId, runId, artifact.id),
    staleTime: 0,
  });
  useEffect(() => {
    const expiresAt = preview.data?.expiresAt
      ? new Date(preview.data.expiresAt).getTime()
      : 0;
    const delay = Math.max(0, expiresAt - Date.now() - 30_000);
    if (!expiresAt) return;
    const timer = window.setTimeout(() => preview.refetch(), delay);
    return () => window.clearTimeout(timer);
  }, [preview.data?.expiresAt, preview.refetch]);
  return (
    <div className="space-y-2">
      <div className="aspect-video overflow-hidden rounded-md border bg-muted">
        {preview.isLoading ? (
          <div
            role="status"
            className="flex h-full items-center justify-center text-sm text-muted-foreground"
          >
            Loading preview…
          </div>
        ) : preview.isError ? (
          <div
            role="alert"
            className="flex h-full items-center justify-center p-3 text-center text-sm text-destructive"
          >
            Preview is unavailable.
          </div>
        ) : preview.data ? (
          <img
            src={preview.data.url}
            alt={alt}
            loading="lazy"
            className="h-full w-full object-contain"
          />
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        {artifact.width} × {artifact.height} · {formatBytes(artifact.byteSize)}
      </p>
      {preview.isError ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => preview.refetch()}
        >
          Reload preview
        </Button>
      ) : null}
    </div>
  );
}

function formatBytes(bytes: number) {
  return bytes < 1024 * 1024
    ? `${Math.round(bytes / 1024)} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
