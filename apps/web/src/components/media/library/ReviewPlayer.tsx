import type { MediaComment, MediaCommentRegion } from "@t3tools/contracts/mediaLibrary";
import { formatPlayerTimecode } from "@t3tools/shared/mediaLibrary";
import { useGT } from "gt-react";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  MaximizeIcon,
  PauseIcon,
  PlayIcon,
  Repeat1Icon,
  Volume2Icon,
  VolumeXIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  type SyntheticEvent,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import { cn } from "~/lib/utils";
import { Button } from "../../ui/button";
import {
  type LoopRange,
  PLAYBACK_RATES,
  loopedTime,
  normalizeLoopRange,
  playerKeyAction,
  regionFromPoints,
  shuttle,
  stepFrameTime,
} from "./reviewPlayer.logic";

export interface ReviewPlayerSource {
  readonly src: string | null;
  readonly label: string;
}

export type CompareMode = "side-by-side" | "wipe";

export interface ReviewPlayerHandle {
  readonly seek: (seconds: number) => void;
  readonly currentTime: () => number;
  readonly loop: () => LoopRange | null;
  readonly setLoop: (loop: LoopRange | null) => void;
  readonly pause: () => void;
}

interface ReviewPlayerProps {
  readonly handleRef: RefObject<ReviewPlayerHandle | null>;
  readonly a: ReviewPlayerSource;
  /** A second version played in step with the first. */
  readonly b: ReviewPlayerSource | null;
  readonly compareMode: CompareMode;
  readonly framesPerSecond: number | null;
  readonly comments: ReadonlyArray<MediaComment>;
  /** Draws a region on the frame instead of playing it; null turns drawing off. */
  readonly onRegionDrawn: ((region: MediaCommentRegion) => void) | null;
  /** The comment being written, outlined on the frame. */
  readonly draftRegion: MediaCommentRegion | null;
  readonly onComment: () => void;
  readonly onLoopChange?: ((loop: LoopRange | null) => void) | undefined;
  readonly onPlayerError: () => void;
}

// How far a second video may drift from the first before it is pulled back.
const COMPARE_DRIFT_SECONDS = 0.06;
const REVERSE_TICK_MS = 100;

function Frame(props: {
  readonly aspect: number;
  readonly className?: string;
  readonly children: React.ReactNode;
}) {
  // The frame is the video's own rectangle, so a region drawn on it maps to the picture.
  return (
    <div className="flex size-full min-h-0 min-w-0 items-center justify-center [container-type:size]">
      <div
        className={cn("relative", props.className)}
        style={{
          width: `min(100cqw, calc(100cqh * ${props.aspect}))`,
          height: `min(100cqh, calc(100cqw / ${props.aspect}))`,
        }}
      >
        {props.children}
      </div>
    </div>
  );
}

function RegionBox(props: {
  readonly region: MediaCommentRegion;
  readonly tone: "comment" | "draft";
}) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute rounded-xs border-2",
        props.tone === "draft" ? "border-warning bg-warning/15" : "border-info bg-info/10",
      )}
      style={{
        left: `${props.region.x * 100}%`,
        top: `${props.region.y * 100}%`,
        width: `${props.region.width * 100}%`,
        height: `${props.region.height * 100}%`,
      }}
    />
  );
}

export function ReviewPlayer(props: ReviewPlayerProps) {
  const gt = useGT();
  const { a, b, compareMode, framesPerSecond, comments } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const videoA = useRef<HTMLVideoElement>(null);
  const videoB = useRef<HTMLVideoElement>(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const [muted, setMuted] = useState(false);
  const [aspect, setAspect] = useState(16 / 9);
  const [loop, setLoopState] = useState<LoopRange | null>(null);
  const [loopPending, setLoopPending] = useState<number | null>(null);
  const [reverseRate, setReverseRate] = useState(0);
  const [wipe, setWipe] = useState(0.5);
  const [drag, setDrag] = useState<{
    readonly x: number;
    readonly y: number;
    readonly toX: number;
    readonly toY: number;
  } | null>(null);
  const reverseTimer = useRef<number | null>(null);

  const setLoop = (next: LoopRange | null) => {
    setLoopState(next);
    props.onLoopChange?.(next);
  };

  const seek = (seconds: number) => {
    const video = videoA.current;
    if (!video) return;
    const limit = Number.isFinite(video.duration) ? video.duration : seconds;
    const next = Math.min(Math.max(0, seconds), limit);
    video.currentTime = next;
    if (videoB.current) videoB.current.currentTime = next;
    setTime(next);
  };

  const stopReverse = () => {
    if (reverseTimer.current !== null) window.clearInterval(reverseTimer.current);
    reverseTimer.current = null;
    setReverseRate(0);
  };

  useImperativeHandle(props.handleRef, () => ({
    seek,
    currentTime: () => videoA.current?.currentTime ?? 0,
    loop: () => loop,
    setLoop,
    pause: () => {
      stopReverse();
      videoA.current?.pause();
    },
  }));

  const play = () => {
    stopReverse();
    const first = videoA.current?.play();
    void videoB.current?.play()?.catch(() => undefined);
    void first?.catch(() => undefined);
  };
  const pause = () => {
    stopReverse();
    videoA.current?.pause();
    videoB.current?.pause();
  };
  const toggle = () => (videoA.current?.paused === false ? pause() : play());

  const startReverse = (nextRate: number) => {
    videoA.current?.pause();
    videoB.current?.pause();
    if (reverseTimer.current !== null) window.clearInterval(reverseTimer.current);
    setReverseRate(nextRate);
    // Browsers cannot play a video backward, so it is stepped back a slice at a time.
    reverseTimer.current = window.setInterval(() => {
      const video = videoA.current;
      if (!video) return;
      if (video.currentTime <= 0) return stopReverse();
      seek(video.currentTime + (nextRate * REVERSE_TICK_MS) / 1000);
    }, REVERSE_TICK_MS);
  };

  const step = (delta: number) => {
    pause();
    const video = videoA.current;
    if (!video) return;
    seek(stepFrameTime({ time: video.currentTime, delta, framesPerSecond, duration }));
  };

  const applyShuttle = (key: "j" | "k" | "l") => {
    const current = reverseTimer.current !== null ? reverseRate : playing ? 1 : 0;
    const next = shuttle({ rate: current }, key).rate;
    if (next === 0) return pause();
    if (next < 0) return startReverse(next);
    stopReverse();
    changeRate(next);
    play();
  };

  const changeRate = (next: number) => {
    setRate(next);
    for (const video of [videoA.current, videoB.current]) if (video) video.playbackRate = next;
  };

  const toggleFullscreen = () => {
    const root = rootRef.current;
    if (!root) return;
    if (root.ownerDocument.fullscreenElement) void root.ownerDocument.exitFullscreen();
    else void root.requestFullscreen?.();
  };

  const setLoopEdge = (edge: "in" | "out") => {
    const current = videoA.current?.currentTime ?? 0;
    if (edge === "in") return setLoopPending(current);
    const range = normalizeLoopRange(loopPending ?? 0, current, duration, framesPerSecond);
    setLoopPending(null);
    setLoop(range);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLElement && event.target.closest("input,textarea,select")) {
      return;
    }
    const action = playerKeyAction(event);
    if (action === null) return;
    event.preventDefault();
    switch (action.type) {
      case "toggle":
        return toggle();
      case "step":
        return step(action.delta ?? 0);
      case "shuttle":
        return applyShuttle(action.key ?? "k");
      case "loop-in":
        return setLoopEdge("in");
      case "loop-out":
        return setLoopEdge("out");
      case "loop-clear":
        setLoopPending(null);
        return setLoop(null);
      case "fullscreen":
        return toggleFullscreen();
      case "mute":
        return setMuted((value) => !value);
      case "comment":
        pause();
        return props.onComment();
      case "seek":
        return seek((videoA.current?.currentTime ?? 0) + (action.delta ?? 0));
    }
  };

  // The browser reports time on its own clock, so the second video, the loop and the clock follow it.
  const onFrame = () => {
    const first = videoA.current;
    if (!first) return;
    const second = videoB.current;
    const looped = loopedTime(first.currentTime, loop);
    if (looped !== null && !first.paused) {
      first.currentTime = looped;
      if (second) second.currentTime = looped;
    } else if (second && Math.abs(second.currentTime - first.currentTime) > COMPARE_DRIFT_SECONDS) {
      second.currentTime = first.currentTime;
    }
    setTime(first.currentTime);
  };

  const scrubFromPointer = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    seek(fraction * duration);
  };

  const pointInFrame = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  };

  const drawing = props.onRegionDrawn !== null;
  const draftRegion =
    drag === null
      ? props.draftRegion
      : regionFromPoints({ x: drag.x, y: drag.y }, { x: drag.toX, y: drag.toY });
  const visibleComments = comments.filter((comment) => {
    const start = comment.startMs / 1000;
    const end = (comment.endMs ?? comment.startMs + 2000) / 1000;
    return comment.region !== null && time >= start && time <= end;
  });

  const videoProps = (source: ReviewPlayerSource, second: boolean) =>
    ({
      src: source.src ?? undefined,
      preload: "auto" as const,
      playsInline: true,
      muted: second || muted,
      ...(second
        ? {
            onLoadedMetadata: (event: SyntheticEvent<HTMLVideoElement>) => {
              // A version opened mid-review starts where the first one is, and plays with it.
              const first = videoA.current;
              if (!first) return;
              event.currentTarget.currentTime = first.currentTime;
              event.currentTarget.playbackRate = first.playbackRate;
              if (!first.paused) void event.currentTarget.play().catch(() => undefined);
            },
          }
        : {}),
      className: "size-full bg-black object-contain",
      "aria-label": source.label,
    }) as const;

  const marker = (ms: number) =>
    duration > 0 ? `${Math.min(100, (ms / 1000 / duration) * 100)}%` : "0%";

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label={gt`Video review player`}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="flex size-full min-h-0 flex-col bg-black text-white outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-white/40"
    >
      <div className="relative min-h-0 flex-1">
        <div
          className={cn(
            "grid size-full",
            b !== null && compareMode === "side-by-side" && "grid-cols-2 gap-px",
          )}
        >
          <div className="relative min-h-0 min-w-0">
            <Frame aspect={aspect}>
              <video
                {...videoProps(a, false)}
                ref={videoA}
                onClick={() => (drawing ? undefined : toggle())}
                onLoadedMetadata={(event) => {
                  const video = event.currentTarget;
                  setDuration(video.duration);
                  if (video.videoWidth > 0 && video.videoHeight > 0) {
                    setAspect(video.videoWidth / video.videoHeight);
                  }
                }}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onSeeked={() => {
                  onFrame();
                }}
                onTimeUpdate={onFrame}
                onError={props.onPlayerError}
              />
              {b !== null && compareMode === "wipe" ? (
                <video
                  {...videoProps(b, true)}
                  ref={videoB}
                  className="pointer-events-none absolute inset-0 size-full bg-black object-contain"
                  style={{ clipPath: `inset(0 0 0 ${wipe * 100}%)` }}
                />
              ) : null}
              {visibleComments.map((comment) =>
                comment.region ? (
                  <RegionBox key={comment.id} region={comment.region} tone="comment" />
                ) : null,
              )}
              {draftRegion ? <RegionBox region={draftRegion} tone="draft" /> : null}
              {drawing ? (
                <div
                  className="absolute inset-0 cursor-crosshair"
                  onPointerDown={(event) => {
                    event.currentTarget.setPointerCapture(event.pointerId);
                    const point = pointInFrame(event);
                    setDrag({ ...point, toX: point.x, toY: point.y });
                  }}
                  onPointerMove={(event) => {
                    if (drag === null) return;
                    const point = pointInFrame(event);
                    setDrag({ ...drag, toX: point.x, toY: point.y });
                  }}
                  onPointerUp={(event) => {
                    if (drag === null) return;
                    const point = pointInFrame(event);
                    const region = regionFromPoints(drag, point);
                    setDrag(null);
                    if (region) props.onRegionDrawn?.(region);
                  }}
                />
              ) : null}
              {b !== null && compareMode === "wipe" ? (
                <div
                  className="absolute inset-y-0 z-10 w-4 -translate-x-1/2 cursor-ew-resize touch-none"
                  style={{ left: `${wipe * 100}%` }}
                  role="slider"
                  aria-label={gt`Wipe position`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(wipe * 100)}
                  tabIndex={0}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowLeft") setWipe((value) => Math.max(0, value - 0.05));
                    else if (event.key === "ArrowRight")
                      setWipe((value) => Math.min(1, value + 0.05));
                    else return;
                    event.stopPropagation();
                  }}
                  onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
                  onPointerMove={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                    const frame = event.currentTarget.parentElement?.getBoundingClientRect();
                    if (frame) {
                      setWipe(Math.min(1, Math.max(0, (event.clientX - frame.left) / frame.width)));
                    }
                  }}
                >
                  <div className="mx-auto h-full w-0.5 bg-white/90 shadow" />
                </div>
              ) : null}
            </Frame>
            <span className="pointer-events-none absolute start-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-2xs">
              {b !== null ? `A · ${a.label}` : a.label}
            </span>
          </div>
          {b !== null && compareMode === "side-by-side" ? (
            <div className="relative min-h-0 min-w-0">
              <Frame aspect={aspect}>
                <video {...videoProps(b, true)} ref={videoB} />
              </Frame>
              <span className="pointer-events-none absolute start-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-2xs">
                {`B · ${b.label}`}
              </span>
            </div>
          ) : null}
          {b !== null && compareMode === "wipe" ? (
            <span className="pointer-events-none absolute end-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-2xs">
              {`B · ${b.label}`}
            </span>
          ) : null}
        </div>
      </div>

      <div className="flex flex-col gap-1.5 border-t border-white/10 bg-black px-3 pt-2 pb-2">
        <div
          role="slider"
          aria-label={gt`Seek`}
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(time)}
          tabIndex={-1}
          className="relative h-5 cursor-pointer touch-none"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            scrubFromPointer(event);
          }}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) scrubFromPointer(event);
          }}
        >
          <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-white/20">
            <div
              className="h-full rounded-full bg-white/70"
              style={{ width: marker(time * 1000) }}
            />
            {loop ? (
              <div
                className="absolute inset-y-0 rounded-full bg-success/60"
                style={{
                  left: marker(loop.startSeconds * 1000),
                  width: `calc(${marker(loop.endSeconds * 1000)} - ${marker(loop.startSeconds * 1000)})`,
                }}
              />
            ) : null}
          </div>
          {comments.map((comment) => (
            <button
              key={comment.id}
              type="button"
              tabIndex={-1}
              aria-label={`${formatPlayerTimecode(comment.startMs / 1000, framesPerSecond)} ${comment.text}`}
              className={cn(
                "absolute top-0 h-2 min-w-1 rounded-sm bg-warning",
                comment.endMs === null && "-translate-x-1/2",
              )}
              style={{
                left: marker(comment.startMs),
                width:
                  comment.endMs === null
                    ? undefined
                    : `calc(${marker(comment.endMs)} - ${marker(comment.startMs)})`,
              }}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => seek(comment.startMs / 1000)}
            />
          ))}
          <div
            className="absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow"
            style={{ left: marker(time * 1000) }}
          />
        </div>

        <div className="flex flex-wrap items-center gap-1 text-xs">
          <Button
            size="icon-sm"
            variant="media-action"
            aria-label={playing ? gt`Pause` : gt`Play`}
            onClick={toggle}
          >
            {playing ? <PauseIcon /> : <PlayIcon />}
          </Button>
          <Button
            size="icon-sm"
            variant="media-action"
            aria-label={gt`Previous frame`}
            onClick={() => step(-1)}
          >
            <ChevronLeftIcon />
          </Button>
          <Button
            size="icon-sm"
            variant="media-action"
            aria-label={gt`Next frame`}
            onClick={() => step(1)}
          >
            <ChevronRightIcon />
          </Button>
          <span className="mx-1 min-w-24 font-mono text-sm tabular-nums" aria-live="off">
            {formatPlayerTimecode(time, framesPerSecond)}
            <span className="text-white/50">{` / ${formatPlayerTimecode(duration, framesPerSecond)}`}</span>
          </span>
          {reverseRate !== 0 ? (
            <span className="rounded bg-white/10 px-1.5 py-0.5 tabular-nums">{`${reverseRate}×`}</span>
          ) : null}
          <label className="ms-1 flex items-center gap-1 text-white/70">
            <span className="sr-only">{gt`Playback speed`}</span>
            <select
              className="rounded border border-white/20 bg-black px-1 py-0.5 text-white"
              value={rate}
              onChange={(event) => changeRate(Number(event.target.value))}
            >
              {[...new Set([...PLAYBACK_RATES, rate])]
                .sort((x, y) => x - y)
                .map((value) => (
                  <option key={value} value={value}>{`${value}×`}</option>
                ))}
            </select>
          </label>
          <Button
            size="compact"
            variant="media-action"
            aria-pressed={loopPending !== null}
            onClick={() => setLoopEdge("in")}
          >
            {gt`Loop in`}
          </Button>
          <Button size="compact" variant="media-action" onClick={() => setLoopEdge("out")}>
            {gt`Loop out`}
          </Button>
          {loop || loopPending !== null ? (
            <Button
              size="compact"
              variant="media-action"
              onClick={() => {
                setLoopPending(null);
                setLoop(null);
              }}
            >
              <Repeat1Icon />
              {loop
                ? `${formatPlayerTimecode(loop.startSeconds, framesPerSecond)}–${formatPlayerTimecode(loop.endSeconds, framesPerSecond)}`
                : gt`Set loop out…`}
            </Button>
          ) : null}
          <span className="flex-1" />
          <Button
            size="icon-sm"
            variant="media-action"
            aria-label={muted ? gt`Unmute` : gt`Mute`}
            onClick={() => setMuted((value) => !value)}
          >
            {muted ? <VolumeXIcon /> : <Volume2Icon />}
          </Button>
          <Button
            size="icon-sm"
            variant="media-action"
            aria-label={gt`Fullscreen`}
            onClick={toggleFullscreen}
          >
            <MaximizeIcon />
          </Button>
        </div>
      </div>
    </div>
  );
}
