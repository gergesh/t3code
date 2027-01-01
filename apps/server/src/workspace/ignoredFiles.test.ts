// oxlint-disable effecttsgo/node-builtin-import -- real Git fixtures with links, which the worker under test must not follow.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  describeJj,
  JjDriverLayer,
  runGit,
  runJj,
  withJjRepo,
} from "../vcs/testing/JjTestSupport.ts";
import { removeIgnoredPaths } from "../vcs/worktreeContentsWorker.ts";
import {
  listIgnoredFiles,
  openCheckout,
  parseTrashRules,
  preciousKeepReason,
} from "./ignoredFiles.ts";

const write = (root: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    const file = NodePath.join(root, name);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
  }
};

const IGNORE = `# jw:trash
# Dependencies.
node_modules
*.log
!keep.log
/generated

.env
# jw:trash-rules tool/.gitignore
late.log
`;

const inspect = (root: string) =>
  Effect.gen(function* () {
    const checkout = yield* openCheckout(root);
    if (checkout === null) return yield* Effect.die("not a checkout");
    const files = yield* listIgnoredFiles(checkout.git);
    return {
      checkout,
      files,
      trash: files.trash.map((entry) => entry.path).toSorted(),
      precious: files.precious.map((entry) => entry.path).toSorted(),
    };
  });

/** A main checkout on `main` with a linked worktree beside it. */
const withWorktree = <A, E, R>(use: (main: string, worktree: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const base = NodeFS.realpathSync(
      yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "t3-ignored-" }),
    );
    const main = NodePath.join(base, "main");
    write(main, {
      ".gitignore": IGNORE,
      "tool/.gitignore": "*\n!.gitignore\n",
      "pkg/.gitignore": "# jw:trash\ndist\n\nlocal\n",
      "pkg/index.ts": "x",
      "generated/tracked.ts": "tracked",
    });
    yield* runGit(main, ["init", "-q", "-b", "main"]);
    yield* runGit(main, ["config", "user.email", "t3@example.com"]);
    yield* runGit(main, ["config", "user.name", "T3"]);
    yield* runGit(main, ["add", "-A", "-f"]);
    yield* runGit(main, ["commit", "-qm", "first"]);
    const worktree = NodePath.join(base, "wt");
    yield* runGit(main, ["worktree", "add", "-q", "-b", "side", worktree]);
    return yield* use(main, worktree);
  }).pipe(Effect.scoped, Effect.provide(JjDriverLayer));

describe("parseTrashRules", () => {
  it("ends a section at a blank line and at any other directive", () => {
    const { lines, adopted, marked } = parseTrashRules(
      "\uFEFF# jw:trash\r\na\r\n \t\r\nb\n# jw:trash\nc\n# jw:precious\nd\n# jw:trash\ne\n# jw:trash-rules x/.gitignore\nf\n",
    );
    assert.deepEqual([...lines], [2, 6, 10]);
    assert.deepEqual([...adopted], ["x/.gitignore"]);
    assert.isTrue(marked);
    assert.isFalse(parseTrashRules("node_modules\n# jw:trashy\ndist\n").marked);
  });
});

describe("listIgnoredFiles", () => {
  it.live("follows the rule Git decides by", () =>
    withWorktree((_main, worktree) =>
      Effect.gen(function* () {
        write(worktree, {
          "node_modules/a/index.js": "a",
          "pkg/node_modules/b/index.js": "b",
          "pkg/dist/out.js": "out",
          "pkg/local": "mine",
          "a.log": "log",
          "late.log": "a later rule without a marker wins",
          "keep.log": "not ignored",
          "tool/cache": "adopted",
          ".env": "S=1",
          // No rule names this folder, but all in it is ignored.
          "mixed/.env": "S=2",
          "mixed/b.log": "log",
          "generated/new.ts": "trash beside a tracked file",
        });
        const { files, trash, precious } = yield* inspect(worktree);
        assert.isTrue(files.marked);
        assert.deepEqual(trash, [
          "a.log",
          "generated/new.ts",
          "mixed/b.log",
          "node_modules",
          "pkg/dist",
          "pkg/node_modules",
          "tool/cache",
        ]);
        assert.deepEqual(precious, [".env", "late.log", "mixed/.env", "pkg/local"]);
      }),
    ),
  );

  it.live("never lists tracked files, nor one that only the last commit still has", () =>
    withWorktree((_main, worktree) =>
      Effect.gen(function* () {
        yield* runGit(worktree, ["rm", "-q", "--cached", "generated/tracked.ts"]);
        write(worktree, { "generated/tracked.ts": "edited after git rm --cached" });
        const { trash } = yield* inspect(worktree);
        assert.deepEqual(trash, []);
      }),
    ),
  );

  it.live("finds no trash without markers", () =>
    withWorktree((main, worktree) =>
      Effect.gen(function* () {
        write(worktree, {
          ".gitignore": "node_modules\n.env\n",
          "pkg/.gitignore": "dist\n",
          "tool/.gitignore": "*\n",
          "node_modules/a.js": "a",
          ".env": "S",
        });
        const { files, trash } = yield* inspect(worktree);
        assert.isFalse(files.marked);
        assert.deepEqual(trash, []);
        assert.isNull(yield* preciousKeepReason(worktree, main, files));
      }),
    ),
  );

  it.live("keeps a checkout for a precious file the main one lacks or has otherwise", () =>
    withWorktree((main, worktree) =>
      Effect.gen(function* () {
        write(worktree, { "node_modules/a.js": "only here", ".env": "S=1", "pkg/local/x": "1" });
        write(main, { ".env": "S=1", "pkg/local/x": "1" });
        const first = yield* inspect(worktree);
        assert.equal(first.checkout.mainRoot, main);
        assert.isNull(yield* preciousKeepReason(worktree, main, first.files));

        write(worktree, { "pkg/local/x": "2" });
        const second = yield* inspect(worktree);
        assert.include(
          yield* preciousKeepReason(worktree, main, second.files),
          "(pkg/local, ignored by pkg/.gitignore:4: local)",
        );
      }),
    ),
  );
});

describe("removeIgnoredPaths", () => {
  it.live("deletes links as links, and leaves repositories and what is behind a link", () =>
    withWorktree((main, worktree) =>
      Effect.sync(() => {
        write(main, { "node_modules/shared.js": "main", "outside/a.log": "main" });
        write(worktree, {
          "a.log": "log",
          "pkg/dist/out.js": "out",
          "pkg/node_modules/repo/.git/HEAD": "ref: refs/heads/main",
        });
        NodeFS.symlinkSync(NodePath.join(main, "node_modules"), `${worktree}/node_modules`);
        NodeFS.symlinkSync(NodePath.join(main, "node_modules"), `${worktree}/pkg/dist/linked`);
        NodeFS.symlinkSync(NodePath.join(main, "outside"), `${worktree}/linked`);
        assert.throws(
          () =>
            removeIgnoredPaths(worktree, [
              "linked/a.log",
              "pkg/node_modules",
              "../main/outside/a.log",
              "node_modules",
              "pkg/dist",
              "a.log",
              "gone",
            ]),
          /behind a link.*is a Git repository.*outside/,
        );
        assert.isFalse(NodeFS.existsSync(`${worktree}/a.log`));
        assert.isFalse(NodeFS.existsSync(`${worktree}/pkg/dist`));
        assert.isUndefined(NodeFS.lstatSync(`${worktree}/node_modules`, { throwIfNoEntry: false }));
        assert.isTrue(NodeFS.existsSync(`${worktree}/pkg/node_modules/repo/.git/HEAD`));
        assert.isTrue(NodeFS.existsSync(`${main}/node_modules/shared.js`));
        assert.isTrue(NodeFS.existsSync(`${main}/outside/a.log`));
      }),
    ),
  );
});

describeJj("listIgnoredFiles in a jj workspace", () => {
  it.live("knows jj's tracked files, which Git's index lacks", () =>
    withJjRepo({ prefix: "t3-ignored-jj-", seed: true }, ({ base, root }) =>
      Effect.gen(function* () {
        write(root, { ".gitignore": IGNORE, "generated/tracked.ts": "tracked" });
        yield* runJj(root, ["file", "track", "--include-ignored", "generated/tracked.ts"]);
        yield* runJj(root, ["commit", "-m", "rules"]);
        const worktree = NodePath.join(base, "ws");
        yield* runJj(root, [
          "workspace",
          "add",
          "--no-colocate",
          "--name",
          "ws",
          "-r",
          "@-",
          worktree,
        ]);
        write(worktree, { "node_modules/a.js": "a", "generated/new.ts": "new", ".env": "S" });
        const { checkout, trash, precious } = yield* inspect(worktree);
        assert.isFalse(checkout.isMain);
        assert.equal(checkout.mainRoot, root);
        assert.deepEqual(trash, ["generated/new.ts", "node_modules"]);
        assert.deepEqual(precious, [".env"]);
        assert.isTrue((yield* inspect(root)).checkout.isMain);
      }).pipe(Effect.scoped, Effect.provide(JjDriverLayer)),
    ),
  );
});
