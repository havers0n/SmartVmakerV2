// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ImageArtifactPreview } from "./image-artifact-preview";
import { generationV2Api } from "./api";

vi.mock("./api", () => ({
  generationV2Api: { getImageArtifactPreview: vi.fn() },
}));
const artifact = {
  id: "00000000-0000-4000-8000-000000000001",
  attemptId: "00000000-0000-4000-8000-000000000002",
  mimeType: "image/png",
  byteSize: 1024,
  width: 100,
  height: 50,
  checksum: "x",
  createdAt: "2020-01-01T00:00:00.000Z",
  previewAvailable: true,
};
function renderPreview() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ImageArtifactPreview
        projectId={artifact.id}
        runId={artifact.id}
        artifact={artifact}
        alt="Scene 1 first frame"
      />
    </QueryClientProvider>,
  );
}
afterEach(() => vi.restoreAllMocks());
describe("ImageArtifactPreview", () => {
  it("shows a loading state and then a lazy normal image", async () => {
    vi.mocked(generationV2Api.getImageArtifactPreview).mockResolvedValue({
      url: "https://example.test/image.png",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    renderPreview();
    expect(screen.getByRole("status").textContent).toContain("Loading preview");
    const image = await screen.findByRole("img", {
      name: "Scene 1 first frame",
    });
    expect(image.getAttribute("loading")).toBe("lazy");
    expect(image.getAttribute("src")).toBe("https://example.test/image.png");
  });
  it("offers a reload after a safe preview error", async () => {
    vi.mocked(generationV2Api.getImageArtifactPreview).mockRejectedValue(
      new Error("nope"),
    );
    renderPreview();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Preview is unavailable",
    );
    screen.getByRole("button", { name: "Reload preview" }).click();
    await waitFor(() =>
      expect(generationV2Api.getImageArtifactPreview).toHaveBeenCalledTimes(2),
    );
  });
});
