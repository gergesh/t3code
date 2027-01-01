import { assert, describe, it } from "@effect/vitest";

import { nestedRepository } from "./JjVfsSettle.ts";
import { formatOverlayIndex, readOverlayIndex } from "./vfsOverlayWorker.ts";

describe("overlay index", () => {
  it("replays what jjfsd appends, and writes an equal index", () => {
    const entries = readOverlayIndex(
      [
        "version\t2",
        "set\tnode_modules\td\t\t755",
        "set\tnode_modules/a\\tb\tx\t1-1\t755",
        "link\tnode_modules/link\tx\t1-1\t755",
        "set\told\td\t",
        "set\told/f\tf\t1-2\t644",
        "set\tnew/f\tf\t1-3\t644",
        "mv\told\tnew",
        "set\tgone\tl\ttarget",
        "rm\tgone",
        "set\tdir/x\tf\t1-4",
        "del\tdir",
        "set\tcut short",
      ].join("\n"),
    );
    assert.deepEqual(
      [...entries].map(([path, entry]) => [path, entry.kind, entry.data]),
      [
        ["node_modules", "d", ""],
        ["node_modules/a\tb", "x", "1-1"],
        ["node_modules/link", "x", "1-1"],
        ["new", "d", ""],
        ["new/f", "f", "1-2"],
      ],
    );
    const written = formatOverlayIndex(entries);
    assert.deepEqual(
      new Map([...readOverlayIndex(written)].toSorted()),
      new Map([...entries].toSorted()),
    );
    assert.equal(written.split("\n").filter((line) => line.startsWith("link\t")).length, 1);
  });

  it("refuses a version or a line it does not know", () => {
    assert.throws(() => readOverlayIndex("version\t3\nset\ta\td\t\n"), /version/);
    assert.throws(() => readOverlayIndex("version\t3\nset\ta\td\t\n", true), /version/);
    assert.throws(() => readOverlayIndex("set\ta\td\t\n"), /version/);
    assert.throws(() => readOverlayIndex("version\t2\nswap\ta\tb\n"), /line/);
  });

  it("finds a repository that jj does not record", () => {
    assert.isNull(nestedRepository(["node_modules", "node_modules/a/HEAD", ".env"]));
    assert.equal(nestedRepository(["clone/.git", "clone/.git/HEAD"]), "clone");
    assert.equal(nestedRepository(["a/b/HEAD", "a/b/objects", "a/b/refs"]), "a/b");
  });
});
