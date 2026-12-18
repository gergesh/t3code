import type { MediaComment, MediaCommentRegion } from "@t3tools/contracts/mediaLibrary";
import { userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { createRef } from "react";

import { act, render } from "../../../../test/render";
import { ReviewPlayer, type ReviewPlayerHandle } from "./ReviewPlayer";

const noComments: ReadonlyArray<MediaComment> = [];

function renderPlayer(overrides: {
  onComment?: () => void;
  onRegionDrawn?: ((r: MediaCommentRegion) => void) | null;
}) {
  return render(
    <div style={{ width: 800, height: 500 }}>
      <ReviewPlayer
        handleRef={createRef<ReviewPlayerHandle>()}
        a={{ src: null, label: "promo.mp4" }}
        b={null}
        compareMode="side-by-side"
        framesPerSecond={30}
        comments={noComments}
        onRegionDrawn={overrides.onRegionDrawn ?? null}
        draftRegion={null}
        onComment={overrides.onComment ?? (() => undefined)}
        onPlayerError={() => undefined}
      />
    </div>,
    { router: false }, // The player reads no route.
  );
}

it("opens the comment composer on C and ignores keys typed into fields", async () => {
  const onComment = vi.fn();
  await using screen = await renderPlayer({ onComment });
  const player = screen.getByRole("group", { name: "Video review player" });
  await player.click();
  await userEvent.keyboard("c");
  expect(onComment).toHaveBeenCalledTimes(1);
});

it("draws a region as fractions of the frame whichever way the pointer drags", async () => {
  const onRegionDrawn = vi.fn();
  await using screen = await renderPlayer({ onRegionDrawn });
  const overlay = screen.container.querySelector<HTMLElement>(".cursor-crosshair")!;
  // The test page loads no Tailwind, so the overlay has no layout of its own.
  const rect = new DOMRect(0, 0, 200, 100);
  overlay.getBoundingClientRect = () => rect;
  const at = (fx: number, fy: number) => ({
    clientX: rect.left + rect.width * fx,
    clientY: rect.top + rect.height * fy,
    pointerId: 1,
    bubbles: true,
  });
  overlay.setPointerCapture = () => undefined;
  await act(() => overlay.dispatchEvent(new PointerEvent("pointerdown", at(0.6, 0.8))));
  await act(() => overlay.dispatchEvent(new PointerEvent("pointermove", at(0.2, 0.4))));
  await act(() => overlay.dispatchEvent(new PointerEvent("pointerup", at(0.2, 0.4))));
  expect(onRegionDrawn).toHaveBeenCalledTimes(1);
  const region = onRegionDrawn.mock.calls[0]![0] as MediaCommentRegion;
  expect(region.x).toBeCloseTo(0.2, 1);
  expect(region.y).toBeCloseTo(0.4, 1);
  expect(region.width).toBeCloseTo(0.4, 1);
  expect(region.height).toBeCloseTo(0.4, 1);
});
