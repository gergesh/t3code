import { expect, it } from "vite-plus/test";

import {
  loopedTime,
  normalizeLoopRange,
  playerKeyAction,
  regionFromPoints,
  shuttle,
  stepFrameTime,
} from "./reviewPlayer.logic";

const key = (key: string, extra: Partial<Parameters<typeof playerKeyAction>[0]> = {}) =>
  playerKeyAction({
    key,
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    ...extra,
  });

it("steps to the middle of the neighbouring frame and stays inside the clip", () => {
  const at = (time: number, delta: number) =>
    stepFrameTime({ time, delta, framesPerSecond: 30, duration: 2 });
  expect(at(0.35, 1)).toBeCloseTo(11.5 / 30);
  expect(at(0.35, -1)).toBeCloseTo(9.5 / 30);
  expect(at(0, -1)).toBeCloseTo(0.5 / 30);
  expect(at(1.99, 1)).toBeCloseTo(59.5 / 30);
});

it("loops from the end of a range back to its start", () => {
  const loop = normalizeLoopRange(3, 1, 10, 30);
  expect(loop).toEqual({ startSeconds: 1, endSeconds: 3 });
  expect(loopedTime(2, loop)).toBeNull();
  expect(loopedTime(3.01, loop)).toBe(1);
  expect(normalizeLoopRange(1, 1.001, 10, 30)).toBeNull();
});

it("speeds J and L up on repeat and stops on K", () => {
  expect(shuttle({ rate: 0 }, "l").rate).toBe(1);
  expect(shuttle({ rate: 1 }, "l").rate).toBe(2);
  expect(shuttle({ rate: 4 }, "l").rate).toBe(4);
  expect(shuttle({ rate: 1 }, "j").rate).toBe(-1);
  expect(shuttle({ rate: -1 }, "j").rate).toBe(-2);
  expect(shuttle({ rate: 2 }, "k").rate).toBe(0);
});

it("turns a drag in any direction into a region and a click into nothing", () => {
  expect(regionFromPoints({ x: 0.6, y: 0.8 }, { x: 0.2, y: 0.4 })).toEqual({
    x: 0.2,
    y: 0.4,
    width: expect.closeTo(0.4),
    height: expect.closeTo(0.4),
  });
  expect(regionFromPoints({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 })).toBeNull();
});

it("maps the review keys and leaves shortcuts with modifiers alone", () => {
  expect(key(" ")).toEqual({ type: "toggle" });
  expect(key(",")).toEqual({ type: "step", delta: -1 });
  expect(key(".", { shiftKey: true })).toEqual({ type: "step", delta: 10 });
  expect(key("L")).toEqual({ type: "shuttle", key: "l" });
  expect(key("c")).toEqual({ type: "comment" });
  expect(key("c", { metaKey: true })).toBeNull();
});
