import type { MediaCommentRegion } from "@t3tools/contracts/mediaLibrary";

export const PLAYBACK_RATES = [0.25, 0.5, 1, 1.5, 2] as const;

/** Used until ffprobe or the decoder says otherwise; review stepping still lands on a frame. */
const FALLBACK_FRAMES_PER_SECOND = 30;

function frameDuration(framesPerSecond: number | null): number {
  return (
    1 / (framesPerSecond && framesPerSecond > 0 ? framesPerSecond : FALLBACK_FRAMES_PER_SECOND)
  );
}

/**
 * The time of the frame `delta` frames from the one showing at `time`. It lands in the middle of
 * the frame, so a decoder that rounds either way still shows that frame.
 */
export function stepFrameTime(input: {
  readonly time: number;
  readonly delta: number;
  readonly framesPerSecond: number | null;
  readonly duration: number;
}): number {
  const frame = frameDuration(input.framesPerSecond);
  const index = Math.floor(input.time / frame + 1e-6) + input.delta;
  const lastIndex = Math.max(0, Math.ceil(input.duration / frame) - 1);
  return (Math.min(Math.max(index, 0), lastIndex) + 0.5) * frame;
}

export interface LoopRange {
  readonly startSeconds: number;
  readonly endSeconds: number;
}

/** A range of at least one frame, inside the clip, in order whichever end was dragged first. */
export function normalizeLoopRange(
  a: number,
  b: number,
  duration: number,
  framesPerSecond: number | null,
): LoopRange | null {
  const start = Math.max(0, Math.min(a, b));
  const end = Math.min(duration, Math.max(a, b));
  return end - start >= frameDuration(framesPerSecond)
    ? { startSeconds: start, endSeconds: end }
    : null;
}

/** Where playback should be after a tick: back at the loop start once it passes the loop end. */
export function loopedTime(time: number, loop: LoopRange | null): number | null {
  if (loop === null) return null;
  return time >= loop.endSeconds || time < loop.startSeconds - 0.25 ? loop.startSeconds : null;
}

export type ShuttleKey = "j" | "k" | "l";

export interface ShuttleState {
  /** Negative plays backward. Zero is paused. */
  readonly rate: number;
}

const FORWARD_SHUTTLE = [1, 2, 4] as const;
const REVERSE_SHUTTLE = [-1, -2, -4] as const;

/** J, K and L as an editing suite has them: repeats of L or J speed up, K stops. */
export function shuttle(state: ShuttleState, key: ShuttleKey): ShuttleState {
  if (key === "k") return { rate: 0 };
  const steps = key === "l" ? FORWARD_SHUTTLE : REVERSE_SHUTTLE;
  const index = steps.indexOf(state.rate as never);
  return { rate: steps[Math.min(index + 1, steps.length - 1)]! };
}

/** Fractions of the frame the pointer spans, whichever corner it started from. */
export function regionFromPoints(
  a: { readonly x: number; readonly y: number },
  b: { readonly x: number; readonly y: number },
): MediaCommentRegion | null {
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  const x = clamp(Math.min(a.x, b.x));
  const y = clamp(Math.min(a.y, b.y));
  const width = clamp(Math.max(a.x, b.x)) - x;
  const height = clamp(Math.max(a.y, b.y)) - y;
  // A click is not a region.
  return width < 0.01 || height < 0.01 ? null : { x, y, width, height };
}

export function describeRegion(region: MediaCommentRegion): string {
  const percent = (value: number) => `${Math.round(value * 100)}%`;
  return `${percent(region.width)} × ${percent(region.height)} of the frame, ${percent(region.x)} from the left and ${percent(region.y)} from the top`;
}

export interface PlayerKeyAction {
  readonly type:
    | "toggle"
    | "step"
    | "shuttle"
    | "loop-in"
    | "loop-out"
    | "loop-clear"
    | "fullscreen"
    | "mute"
    | "comment"
    | "seek";
  readonly delta?: number;
  readonly key?: ShuttleKey;
}

/** What a key does in the player, or null when it is not the player's. */
export function playerKeyAction(event: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
}): PlayerKeyAction | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  switch (event.key) {
    case " ":
      return { type: "toggle" };
    case ",":
      return { type: "step", delta: event.shiftKey ? -10 : -1 };
    case ".":
      return { type: "step", delta: event.shiftKey ? 10 : 1 };
    case "<":
      return { type: "step", delta: -10 };
    case ">":
      return { type: "step", delta: 10 };
    case "j":
    case "J":
      return { type: "shuttle", key: "j" };
    case "k":
    case "K":
      return { type: "shuttle", key: "k" };
    case "l":
    case "L":
      return { type: "shuttle", key: "l" };
    case "i":
    case "I":
      return { type: "loop-in" };
    case "o":
    case "O":
      return { type: "loop-out" };
    case "x":
    case "X":
      return { type: "loop-clear" };
    case "f":
    case "F":
      return { type: "fullscreen" };
    case "m":
    case "M":
      return { type: "mute" };
    case "c":
    case "C":
      return { type: "comment" };
    case "ArrowLeft":
      return { type: "seek", delta: event.shiftKey ? -5 : -1 };
    case "ArrowRight":
      return { type: "seek", delta: event.shiftKey ? 5 : 1 };
    default:
      return null;
  }
}
