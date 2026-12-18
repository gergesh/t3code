import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as MediaComments from "./MediaComments.ts";
import * as Sqlite from "./Sqlite.ts";

const layer = MediaComments.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const projectId = ProjectId.make("project-1");
const base = {
  projectId,
  path: "out/promo.mp4",
  fingerprint: "a1",
  startMs: 1_000,
  endMs: null,
  region: null,
  text: "Logo is clipped",
  createdAt: "2026-12-18T10:00:00.000Z",
};

it.layer(layer)("MediaCommentRepository", (it) => {
  it.effect("keeps a comment on the version it was written for through edits", () =>
    Effect.gen(function* () {
      const comments = yield* MediaComments.MediaCommentRepository;
      yield* comments.save({ ...base, id: "late", startMs: 9_000 });
      yield* comments.save({
        ...base,
        id: "early",
        region: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
      });
      yield* comments.markSent({
        projectId,
        path: base.path,
        ids: ["early"],
        sentAt: "2026-12-18T11:00:00.000Z",
      });

      const listed = yield* comments.list({ projectId, path: base.path });
      assert.deepStrictEqual(
        listed.map((comment) => [comment.id, comment.startMs, comment.sentAt]),
        [
          ["early", 1_000, "2026-12-18T11:00:00.000Z"],
          ["late", 9_000, null],
        ],
      );
      assert.deepStrictEqual(listed[0]?.region, { x: 0.1, y: 0.2, width: 0.3, height: 0.4 });

      // An edit moves the comment and sends it again, but the render it is about stays the same.
      yield* comments.save({
        ...base,
        id: "early",
        fingerprint: "b2",
        startMs: 2_000,
        endMs: 3_000,
        text: "Fixed?",
        createdAt: "2026-12-19T00:00:00.000Z",
      });
      const edited = (yield* comments.list({ projectId, path: base.path })).find(
        (comment) => comment.id === "early",
      );
      assert.deepStrictEqual(
        [edited?.fingerprint, edited?.startMs, edited?.endMs, edited?.text, edited?.sentAt],
        ["a1", 2_000, 3_000, "Fixed?", null],
      );
      assert.strictEqual(edited?.createdAt, base.createdAt);

      yield* comments.delete({ projectId, path: base.path, id: "late" });
      assert.deepStrictEqual(
        (yield* comments.list({ projectId, path: base.path })).map((comment) => comment.id),
        ["early"],
      );
      assert.deepStrictEqual(
        yield* comments.list({ projectId: ProjectId.make("other"), path: base.path }),
        [],
      );
    }),
  );
});
