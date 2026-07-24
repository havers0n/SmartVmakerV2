"use client";

import React, { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ImageGenerationStatusResponse } from "@scrimspec/shared-types";
import { Badge } from "@/shared/components/ui/badge";
import { Button } from "@/shared/components/ui/button";
import { Card } from "@/shared/components/ui/card";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/shared/components/ui/alert-dialog";
import { generationV2Api } from "./api";
import { ImageArtifactPreview } from "./image-artifact-preview";
import {
  deriveImageSlots,
  imageGenerationPollInterval,
  imageStatusLabel,
} from "./image-generation-model";
import { newIdempotencyKey } from "./model";

const keyForStatus = (projectId: string, runId: string) => [
  "image-generation-status",
  projectId,
  runId,
];

export function ImageGenerationPanel({
  projectId,
  runId,
  currentApprovedRevisionId,
  approvedSceneCount = 0,
  imageModel,
}: {
  projectId: string;
  runId: string;
  currentApprovedRevisionId: string | null;
  approvedSceneCount?: number;
  imageModel: { provider?: string; modelId?: string };
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const enqueueKey = useRef<string>();
  const retryKeys = useRef(new Map<string, string>());
  const query = useQuery({
    queryKey: keyForStatus(projectId, runId),
    queryFn: () => generationV2Api.getImageGenerationStatus(projectId, runId),
    enabled: !!currentApprovedRevisionId,
    refetchInterval: (state) => {
      const data = state.state.data;
      return currentApprovedRevisionId && data
        ? imageGenerationPollInterval(
            data,
            currentPlanId(data, currentApprovedRevisionId),
            document.hidden,
          )
        : false;
    },
    refetchIntervalInBackground: false,
  });
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: keyForStatus(projectId, runId) });
  const enqueue = useMutation({
    mutationFn: () => {
      if (!currentApprovedRevisionId)
        throw new Error("No current approved revision");
      enqueueKey.current ??= newIdempotencyKey("submit");
      return generationV2Api.enqueueImageGeneration(
        projectId,
        runId,
        { approvedRevisionId: currentApprovedRevisionId },
        enqueueKey.current,
      );
    },
    onSuccess: async () => {
      enqueueKey.current = undefined;
      setOpen(false);
      await invalidate();
    },
  });
  const retry = useMutation({
    mutationFn: ({ attemptId }: { attemptId: string }) => {
      const key =
        retryKeys.current.get(attemptId) ?? newIdempotencyKey("retry");
      retryKeys.current.set(attemptId, key);
      return generationV2Api.retryImageAttempt(
        projectId,
        runId,
        attemptId,
        key,
      );
    },
    onSuccess: async (_, { attemptId }) => {
      retryKeys.current.delete(attemptId);
      await invalidate();
    },
  });
  if (!currentApprovedRevisionId) return null;
  const status = query.data;
  const currentPlan = status
    ? status.scenePlans.find(
        (plan) => plan.revisionId === currentApprovedRevisionId,
      )
    : undefined;
  const sceneCount = currentPlan?.scenes.length ?? approvedSceneCount;
  const roles = currentPlan?.requiredFrames ?? ["first", "last"];
  const count = sceneCount * roles.length;
  return (
    <section aria-label="Keyframe generation" className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold">Keyframe generation</h2>
        <p className="text-sm text-muted-foreground">
          Current approved revision · {sceneCount} scenes · {count} frames:{" "}
          {roles.join(" + ")}
        </p>
        <p className="text-sm text-muted-foreground">
          Provider: {imageModel.provider ?? "—"} · Model:{" "}
          {imageModel.modelId ?? "—"}
        </p>
      </div>
      {query.isError ? (
        <p role="alert" className="text-sm text-destructive">
          Image generation status could not be loaded.
        </p>
      ) : null}
      {!currentPlan ? (
        <Card className="p-5">
          <p className="text-sm text-muted-foreground">
            No keyframes have been generated for the current approved revision.
          </p>
          <AlertDialog open={open} onOpenChange={setOpen}>
            <AlertDialogTrigger asChild>
              <Button className="mt-4" disabled={enqueue.isPending}>
                Generate keyframes
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Generate keyframes?</AlertDialogTitle>
                <AlertDialogDescription>
                  This will create {count} paid image-generation requests.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={(event) => {
                    event.preventDefault();
                    enqueue.mutate();
                  }}
                  disabled={enqueue.isPending}
                >
                  Generate {count} keyframes
                </AlertDialogAction>
              </AlertDialogFooter>
              {enqueue.isError ? (
                <p role="alert" className="text-sm text-destructive">
                  Generation could not be started. Please retry.
                </p>
              ) : null}
            </AlertDialogContent>
          </AlertDialog>
        </Card>
      ) : status ? (
        <PlanGrid
          planId={currentPlan.id}
          status={status}
          projectId={projectId}
          runId={runId}
          onRetry={(attemptId) => retry.mutate({ attemptId })}
          retrying={retry.isPending}
        />
      ) : null}
      {status ? (
        <PreviousPlans
          status={status}
          currentRevisionId={currentApprovedRevisionId}
          projectId={projectId}
          runId={runId}
          onRetry={(attemptId) => retry.mutate({ attemptId })}
          retrying={retry.isPending}
        />
      ) : null}
    </section>
  );
}

function currentPlanId(
  status: ImageGenerationStatusResponse,
  revisionId: string,
) {
  return (
    status.scenePlans.find((plan) => plan.revisionId === revisionId)?.id ?? ""
  );
}
function PlanGrid({
  planId,
  status,
  projectId,
  runId,
  onRetry,
  retrying,
}: {
  planId: string;
  status: ImageGenerationStatusResponse;
  projectId: string;
  runId: string;
  onRetry: (id: string) => void;
  retrying: boolean;
}) {
  const slots = deriveImageSlots(status, planId);
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {slots.map((slot) => (
        <Card key={`${slot.sceneIndex}-${slot.frameRole}`} className="p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-medium">
              Scene {slot.sceneIndex + 1} {slot.frameRole} frame
            </h3>
            <Badge
              variant={
                slot.state.includes("failed") ? "destructive" : "secondary"
              }
            >
              {imageStatusLabel(slot.state)}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {slot.latestAttempt
              ? `Attempt ${slot.latestAttempt.attemptNumber} · ${slot.latestAttempt.provider}/${slot.latestAttempt.modelId}`
              : "No attempt"}
          </p>
          <div className="mt-3">
            {slot.displayArtifact ? (
              <ImageArtifactPreview
                projectId={projectId}
                runId={runId}
                artifact={slot.displayArtifact}
                alt={`Scene ${slot.sceneIndex + 1} ${slot.frameRole} frame`}
              />
            ) : (
              <div className="aspect-video rounded-md border bg-muted p-3 text-sm text-muted-foreground">
                {imageStatusLabel(slot.state)}
              </div>
            )}
          </div>
          {slot.latestAttempt?.failureSummary ? (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {slot.latestAttempt.failureSummary}
            </p>
          ) : null}
          {slot.canRetry && slot.latestAttempt ? (
            <Button
              className="mt-3"
              size="sm"
              variant="outline"
              disabled={retrying}
              aria-label={`Retry scene ${slot.sceneIndex + 1} ${slot.frameRole} frame`}
              onClick={() => onRetry(slot.latestAttempt!.id)}
            >
              Retry
            </Button>
          ) : null}
        </Card>
      ))}
    </div>
  );
}
function PreviousPlans({
  status,
  currentRevisionId,
  projectId,
  runId,
  onRetry,
  retrying,
}: {
  status: ImageGenerationStatusResponse;
  currentRevisionId: string;
  projectId: string;
  runId: string;
  onRetry: (id: string) => void;
  retrying: boolean;
}) {
  const previous = status.scenePlans.filter(
    (plan) => plan.revisionId !== currentRevisionId,
  );
  if (!previous.length) return null;
  return (
    <details className="rounded-md border p-4">
      <summary className="cursor-pointer font-medium">
        Previous scenario revisions
      </summary>
      {previous.map((plan) => (
        <details key={plan.id} className="mt-3 rounded border p-3">
          <summary className="cursor-pointer text-sm">
            Created {new Date(plan.createdAt).toLocaleString()} ·{" "}
            {plan.scenes.length} scenes ·{" "}
            {
              deriveImageSlots(status, plan.id).filter(
                (slot) => slot.displayArtifact,
              ).length
            }{" "}
            generated frames
          </summary>
          <div className="mt-3">
            <PlanGrid
              planId={plan.id}
              status={status}
              projectId={projectId}
              runId={runId}
              onRetry={onRetry}
              retrying={retrying}
            />
          </div>
        </details>
      ))}
    </details>
  );
}
