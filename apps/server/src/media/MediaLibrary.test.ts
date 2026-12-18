import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../processRunner.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as MediaLibrary from "./MediaLibrary.ts";
import { normalizeMediaFolder, parseProbeOutput } from "./MediaLibrary.ts";

const layer = MediaLibrary.layer.pipe(
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(T3ProjectFileLoader.layer),
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(NodeServices.layer),
);

const write = Effect.fn(function* (root: string, relativePath: string, contents = "x") {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(root, relativePath);
  yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
  yield* fileSystem.writeFileString(target, contents);
});

const firstSnapshot = Effect.fn(function* (root: string) {
  const library = yield* MediaLibrary.MediaLibrary;
  const head = yield* Stream.runHead(library.changes(root));
  return head._tag === "Some" ? head.value : undefined;
});

it.layer(layer)("MediaLibrary", (it) => {
  it.effect("lists renders from the default folders, newest first", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-media-library-" });
        yield* write(root, "out/promo-001.mp4");
        yield* write(root, "renders/nested/clip.webm");
        yield* write(root, "output/frame.png");
        yield* write(root, "out/notes.txt");
        yield* write(root, "out/.hidden.mp4");
        yield* write(root, "out/node_modules/dep.mp4");
        yield* write(root, "src/not-scanned.mp4");

        const snapshot = yield* firstSnapshot(root);
        assert.deepStrictEqual(snapshot?.folders, ["out", "renders", "output"]);
        assert.deepStrictEqual(snapshot?.files.map((file) => file.path).toSorted(), [
          "out/promo-001.mp4",
          "output/frame.png",
          "renders/nested/clip.webm",
        ]);
        assert.deepStrictEqual(snapshot?.files.map((file) => file.kind).toSorted(), [
          "image",
          "video",
          "video",
        ]);
      }),
    ),
  );

  it.effect("scans the folders t3.json names and nothing outside the project", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-media-library-" });
        const root = path.join(base, "project");
        yield* write(base, "outside/secret.mp4");
        yield* write(
          root,
          "t3.json",
          JSON.stringify({ mediaFolders: ["video", "../outside", "linked"] }),
        );
        yield* write(root, "video/final.mp4");
        yield* write(root, "out/ignored.mp4");
        yield* fileSystem.symlink(path.join(base, "outside"), path.join(root, "linked"));

        const snapshot = yield* firstSnapshot(root);
        assert.deepStrictEqual(snapshot?.folders, ["video", "linked"]);
        assert.deepStrictEqual(
          snapshot?.files.map((file) => file.path),
          ["video/final.mp4"],
        );
      }),
    ),
  );
});

// A file watch fires on the wall clock, so this one runs live.
it.live("sends a new snapshot when a render appears", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-media-library-" });
      yield* write(root, "out/a.mp4");
      const library = yield* MediaLibrary.MediaLibrary;
      const snapshots = yield* library.changes(root).pipe(
        Stream.tap((snapshot) =>
          snapshot.files.length === 1 ? write(root, "out/b.mp4") : Effect.void,
        ),
        Stream.take(2),
        Stream.runCollect,
      );
      assert.deepStrictEqual(
        snapshots.map((snapshot) => snapshot.files.map((file) => file.path).toSorted()),
        [["out/a.mp4"], ["out/a.mp4", "out/b.mp4"]],
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it("normalizes configured folders", () => {
  assert.strictEqual(normalizeMediaFolder("./out/"), "out");
  assert.strictEqual(normalizeMediaFolder("renders\\final"), "renders/final");
  assert.strictEqual(normalizeMediaFolder("../x"), null);
  assert.strictEqual(normalizeMediaFolder("/etc"), null);
  assert.strictEqual(normalizeMediaFolder("."), null);
});

it("reads frame rate and size from ffprobe output", () => {
  assert.deepStrictEqual(
    parseProbeOutput(
      JSON.stringify({
        streams: [{ width: 1280, height: 720, avg_frame_rate: "30000/1001", r_frame_rate: "30/1" }],
        format: { duration: "4.5" },
      }),
    ),
    { durationSeconds: 4.5, framesPerSecond: 30000 / 1001, width: 1280, height: 720 },
  );
  assert.strictEqual(parseProbeOutput("not json"), null);
});
