import type { MediaLibraryFile } from "@t3tools/contracts/mediaLibrary";
import { describe, expect, it } from "vite-plus/test";

import {
  formatMediaTimeRange,
  formatPlayerTimecode,
  groupMediaLibraryFiles,
  mediaLibraryKindForPath,
  stripVersionSuffix,
} from "./mediaLibrary.ts";

const file = (path: string, modifiedAtMs: number): MediaLibraryFile => ({
  path,
  kind: mediaLibraryKindForPath(path) ?? "video",
  sizeBytes: 1,
  modifiedAtMs,
  fingerprint: `${path}:${modifiedAtMs}`,
});

describe("mediaLibraryKindForPath", () => {
  it("lists renders and leaves vector assets and other files out", () => {
    expect(mediaLibraryKindForPath("out/a.MP4")).toBe("video");
    expect(mediaLibraryKindForPath("out/a.png")).toBe("image");
    expect(mediaLibraryKindForPath("out/a.wav")).toBe("audio");
    expect(mediaLibraryKindForPath("out/logo.svg")).toBeNull();
    expect(mediaLibraryKindForPath("out/render.log")).toBeNull();
    expect(mediaLibraryKindForPath("out/.mp4")).toBeNull();
  });
});

describe("stripVersionSuffix", () => {
  it.each([
    ["promo-003", "promo"],
    ["promo_v2", "promo"],
    ["promo v2.1", "promo"],
    ["promo-2026-12-18T10-04", "promo"],
    ["promo_20261218_1004", "promo"],
    ["promo (3)", "promo"],
    ["promo-final", "promo"],
    ["scene2", "scene2"],
    ["2026-12-18", ""],
  ])("%s becomes %s", (name, expected) => {
    expect(stripVersionSuffix(name)).toBe(expected);
  });
});

describe("groupMediaLibraryFiles", () => {
  it("groups numbered, timestamped and run-folder versions, newest first", () => {
    const groups = groupMediaLibraryFiles([
      file("out/promo-001.mp4", 100),
      file("out/promo-003.mp4", 300),
      file("out/promo-002.mp4", 200),
      file("renders/run-1/intro.mp4", 150),
      file("renders/run-2/intro.mp4", 400),
      file("out/promo-003.png", 50),
    ]);
    expect(groups.map((group) => [group.title, group.versions.map((v) => v.path)])).toEqual([
      ["renders/run/intro", ["renders/run-2/intro.mp4", "renders/run-1/intro.mp4"]],
      ["out/promo", ["out/promo-003.mp4", "out/promo-002.mp4", "out/promo-001.mp4"]],
      ["out/promo", ["out/promo-003.png"]],
    ]);
  });
});

describe("timecodes", () => {
  it("labels a range the way an agent reads it", () => {
    expect(formatMediaTimeRange(62_350, null)).toBe("1:02.350");
    expect(formatMediaTimeRange(62_350, 3_723_000)).toBe("1:02.350–1:02:03.000");
  });

  it("counts frames inside the second", () => {
    expect(formatPlayerTimecode(12.5, 30)).toBe("00:12:15");
    expect(formatPlayerTimecode(0.999, 24)).toBe("00:00:23");
    expect(formatPlayerTimecode(1.25, null)).toBe("00:01.250");
  });
});
