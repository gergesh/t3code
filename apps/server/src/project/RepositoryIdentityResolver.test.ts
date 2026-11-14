import * as Layer from "effect/Layer";
import type * as Duration from "effect/Duration";
// @effect-diagnostics nodeBuiltinImport:off - realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { createJjRepo, JJ_AVAILABLE } from "../vcs/testing/JjTestSupport.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const markerStatInterceptor = vi.hoisted(() => ({
  failPath: null as string | null,
  errorCode: "EACCES",
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFS>();
  return {
    ...actual,
    statSync: (...args: Parameters<typeof actual.statSync>) => {
      if (args[0] === markerStatInterceptor.failPath) {
        throw Object.assign(new Error("marker stat failed"), {
          code: markerStatInterceptor.errorCode,
        });
      }
      return actual.statSync(...args);
    },
  };
});

const normalizePathSeparators = (value: string) => value.replaceAll("\\", "/");
const normalizeResolvedPath = (value: string) => normalizePathSeparators(value);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    return yield* processRunner.run({
      command: "git",
      args: ["-C", cwd, ...args],
    });
  }).pipe(Effect.provide(ProcessRunner.layer));

const layerRepositoryIdentityResolverTest = (options: {
  readonly positiveCacheTtl?: Duration.Input;
  readonly negativeCacheTtl?: Duration.Input;
}) =>
  Layer.effect(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
    RepositoryIdentityResolver.make({
      cacheCapacity: 16,
      ...options,
    }),
  ).pipe(
    Layer.provide(ProcessRunner.layer),
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        detect: () => Effect.succeed(null),
      }),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "RepositoryIdentityResolverLive",
  (it) => {
    it.effect("does not inherit an ancestor jj identity for a missing cwd", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-missing-cwd-",
        });
        yield* fileSystem.makeDirectory(path.join(root, ".jj", "repo"), { recursive: true });
        const cwd = path.join(root, "deleted");
        expect(RepositoryIdentityResolver.resolveRepositoryRootFromMarkers(cwd)).toBeNull();
        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        expect(yield* resolver.resolve(cwd)).toBeNull();
      }).pipe(Effect.provide(layerRepositoryIdentityResolverTest({}))),
    );

    it.effect.each(["ENOENT", "ENOTDIR"])(
      "continues to the parent when a jj marker stat fails with %s",
      (code) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-repository-identity-marker-absent-",
          });
          yield* fileSystem.makeDirectory(path.join(root, ".jj", "repo"), { recursive: true });
          const nested = path.join(root, "nested");
          yield* fileSystem.makeDirectory(nested);
          markerStatInterceptor.failPath = path.join(nested, ".jj");
          markerStatInterceptor.errorCode = code;
          try {
            expect(RepositoryIdentityResolver.resolveRepositoryRootFromMarkers(nested)).toBe(
              NodeFS.realpathSync(root),
            );
          } finally {
            markerStatInterceptor.failPath = null;
          }
        }),
    );

    it.effect("normalizes equivalent GitHub remotes into a stable repository identity", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-test-",
        });

        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const identity = yield* resolver.resolve(cwd);
        // Native realpath matches git's long paths when Windows temp dirs use 8.3 names.
        const resolvedIdentityRoot =
          identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
        const resolvedCwd = NodeFS.realpathSync.native(cwd);

        expect(identity).not.toBeNull();
        expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(
          normalizeResolvedPath(resolvedCwd),
        );
        expect(identity?.displayName).toBe("T3Tools/t3code");
        expect(identity?.provider).toBe("github");
        expect(identity?.owner).toBe("T3Tools");
        expect(identity?.name).toBe("t3code");
        expect(yield* resolver.resolve(path.join(cwd, ".git"))).toBeNull();
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
    );

    it.effect("keys a remote behind an SSH host alias by the host ssh config resolves it to", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const aliasDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-ssh-alias-test-",
        });
        const plainDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-ssh-plain-test-",
        });

        yield* git(aliasDir, ["init"]);
        yield* git(aliasDir, ["remote", "add", "origin", "git@github.com-personal:owner/repo.git"]);
        yield* git(plainDir, ["init"]);
        yield* git(plainDir, ["remote", "add", "origin", "git@github.com:owner/repo.git"]);

        const runner = yield* ProcessRunner.ProcessRunner;
        // Stands in for `Host github.com-personal` / `HostName github.com` in ~/.ssh/config.
        const resolver = yield* RepositoryIdentityResolver.make().pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              input.command === "ssh" && input.args.includes("-G")
                ? Effect.succeed({
                    stdout: input.args.some((arg) => arg.includes("github.com-personal"))
                      ? "user git\nhostname github.com\nport 22\n"
                      : `hostname ${input.args.at(-1) ?? ""}\nport 22\n`,
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                    timedOut: false,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  })
                : runner.run(input),
          }),
          Effect.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({ detect: () => Effect.succeed(null) }),
          ),
        );

        const aliasIdentity = yield* resolver.resolve(aliasDir);
        const plainIdentity = yield* resolver.resolve(plainDir);

        expect(plainIdentity?.canonicalKey).toBe("github.com/owner/repo");
        expect(aliasIdentity?.canonicalKey).toBe(plainIdentity?.canonicalKey);
        expect(aliasIdentity?.locator.remoteUrl).toBe("git@github.com-personal:owner/repo.git");
      }).pipe(Effect.provide(ProcessRunner.layer)),
    );

    it.effect("keeps a login embedded in a remote URL out of the identity", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-credentials-test-",
        });

        yield* git(cwd, ["init"]);
        yield* git(cwd, [
          "remote",
          "add",
          "origin",
          "https://me:origin-secret@github.com/me/t3code.git",
        ]);
        yield* git(cwd, [
          "remote",
          "add",
          "upstream",
          "https://x-access-token:upstream-secret@github.com/T3Tools/t3code.git?token=query-secret",
        ]);

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const identity = yield* resolver.resolve(cwd);
        expect(identity?.locator.remoteUrl).toBe("https://github.com/T3Tools/t3code.git");
        expect(identity?.origin?.remoteUrl).toBe("https://github.com/me/t3code.git");
        expect(JSON.stringify(identity)).not.toContain("secret");
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
    );

    it.effect.each(["repo"])(
      "returns the git top-level root path when resolving from a nested workspace in %j",
      (rootName) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-repository-identity-nested-root-test-",
          });
          const repoRoot = path.join(tempDir, rootName);
          const nestedWorkspace = path.join(repoRoot, "packages", "web");

          yield* fileSystem.makeDirectory(nestedWorkspace, { recursive: true });
          yield* git(repoRoot, ["init"]);
          yield* git(repoRoot, ["remote", "add", "origin", "git@github.com:T3Tools/t3code.git"]);

          const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
          const identity = yield* resolver.resolve(nestedWorkspace);
          const resolvedIdentityRoot =
            identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
          const resolvedRepoRoot = NodeFS.realpathSync.native(repoRoot);

          expect(identity).not.toBeNull();
          expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
          expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(
            normalizeResolvedPath(resolvedRepoRoot),
          );
          expect(identity?.linkedCheckout).toBeUndefined();

          const worktree = path.join(tempDir, `${rootName}-feature`);
          yield* git(repoRoot, [
            "-c",
            "user.name=T3",
            "-c",
            "user.email=t3@example.test",
            "commit",
            "--allow-empty",
            "-m",
            "seed",
          ]);
          yield* git(repoRoot, ["worktree", "add", "-b", "feature", worktree]);
          const worktreeIdentity = yield* resolver.resolve(worktree);
          expect(worktreeIdentity?.canonicalKey).toBe("github.com/t3tools/t3code");
          expect(worktreeIdentity?.linkedCheckout).toBe(true);
        }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
    );

    it.effect.each(["bare clone", "dot-bare"] as const)(
      "keeps a nested %s from inheriting an ancestor jj identity",
      (layout) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-repository-identity-nested-bare-",
          });
          yield* fileSystem.makeDirectory(path.join(root, ".jj", "repo"), { recursive: true });
          const nested = path.join(root, "nested");
          yield* fileSystem.makeDirectory(nested);
          const bareGitDir = layout === "dot-bare" ? path.join(nested, ".bare") : nested;
          yield* git(nested, ["init", "--bare", bareGitDir]);
          if (layout === "dot-bare") {
            yield* fileSystem.writeFileString(path.join(nested, ".git"), "gitdir: ./.bare\n");
          }
          yield* git(nested, [
            "--git-dir",
            bareGitDir,
            "remote",
            "add",
            "origin",
            "git@github.com:T3Tools/nested.git",
          ]);

          const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
          const projectRoots = layout === "dot-bare" ? [nested, bareGitDir] : [nested];
          for (const projectRoot of projectRoots) {
            expect(
              RepositoryIdentityResolver.resolveRepositoryRootFromMarkers(projectRoot),
            ).toBeNull();
            const identity = yield* resolver.resolve(projectRoot);
            expect(identity?.canonicalKey).toBe("github.com/t3tools/nested");
            const resolvedIdentityRoot =
              identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
            expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(
              normalizeResolvedPath(NodeFS.realpathSync.native(bareGitDir)),
            );
          }
        }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
    );

    it.effect(
      "returns null for non-git, missing and no-remote folders, probing only what can exist",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const nonGitDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-repository-identity-non-git-",
          });
          const gitDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-repository-identity-no-remote-",
          });

          yield* git(gitDir, ["init"]);

          const runner = yield* ProcessRunner.ProcessRunner;
          const runs: Array<ReadonlyArray<string>> = [];
          const resolver = yield* RepositoryIdentityResolver.make().pipe(
            Effect.provideService(ProcessRunner.ProcessRunner, {
              run: (input) =>
                Effect.suspend(() => {
                  runs.push(input.args);
                  return runner.run(input);
                }),
            }),
            Effect.provide(
              Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                detect: () => Effect.succeed(null),
              }),
            ),
          );
          const bareProbes = () =>
            runs.filter((args) => args.some((arg) => arg.startsWith("--git-dir=")));

          expect(yield* resolver.resolve(path.join(nonGitDir, "deleted"))).toBeNull();
          expect(runs).toEqual([]);

          expect(yield* resolver.resolve(nonGitDir)).toBeNull();
          expect(bareProbes()).toEqual([]);

          expect(yield* resolver.resolve(gitDir)).toBeNull();
        }).pipe(Effect.provide(ProcessRunner.layer)),
    );

    it.effect.each(["add", "replace"] as const)(
      "refreshes the primary upstream after %s before cache expiry",
      (change) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const cwd = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-repository-identity-upstream-test-",
          });

          yield* git(cwd, ["init"]);
          yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/t3code.git"]);
          if (change === "replace") {
            yield* git(cwd, ["remote", "add", "upstream", "git@github.com:T3Tools/previous.git"]);
          }

          const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
          const initialIdentity = yield* resolver.resolve(cwd);
          expect(initialIdentity?.canonicalKey).toBe(
            change === "add" ? "github.com/julius/t3code" : "github.com/t3tools/previous",
          );

          yield* git(cwd, [
            "remote",
            change === "add" ? "add" : "set-url",
            "upstream",
            "git@github.com:T3Tools/t3code.git",
          ]);
          expect(yield* resolver.resolve(cwd)).toEqual(initialIdentity);
          const identity = yield* resolver.resolve(cwd, { refresh: true });

          expect(identity).not.toBeNull();
          expect(identity?.locator.remoteName).toBe("upstream");
          expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
          expect(identity?.displayName).toBe("T3Tools/t3code");
          expect(yield* resolver.resolve(cwd)).toEqual(identity);
        }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
    );

    it.effect("reports a fork's own remote as origin next to the upstream identity", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-fork-test-",
        });

        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/t3code-fork.git"]);
        yield* git(cwd, ["remote", "add", "upstream", "git@github.com:T3Tools/t3code.git"]);

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const identity = yield* resolver.resolve(cwd);

        expect(identity?.canonicalKey).toBe("github.com/t3tools/t3code");
        expect(identity?.displayName).toBe("T3Tools/t3code");
        expect(identity?.origin).toEqual({
          canonicalKey: "github.com/julius/t3code-fork",
          remoteUrl: "git@github.com:julius/t3code-fork.git",
          displayName: "julius/t3code-fork",
        });
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
    );

    it.effect("uses the fork as the identity when gh repo set-default points at it", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-gh-default-test-",
        });

        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/t3code-fork.git"]);
        yield* git(cwd, ["remote", "add", "upstream", "git@github.com:T3Tools/t3code.git"]);
        yield* git(cwd, ["config", "remote.origin.gh-resolved", "base"]);

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const identity = yield* resolver.resolve(cwd);

        expect(identity?.canonicalKey).toBe("github.com/julius/t3code-fork");
        expect(identity?.locator.remoteName).toBe("origin");
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
    );

    it.effect("uses the last remote path segment as the repository name for nested groups", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-repository-identity-nested-group-test-",
        });

        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@gitlab.com:T3Tools/platform/t3code.git"]);

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const identity = yield* resolver.resolve(cwd);

        expect(identity).not.toBeNull();
        expect(identity?.canonicalKey).toBe("gitlab.com/t3tools/platform/t3code");
        expect(identity?.displayName).toBe("T3Tools/platform/t3code");
        expect(identity?.owner).toBe("T3Tools");
        expect(identity?.name).toBe("t3code");
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
    );
    it.effect.skipIf(!JJ_AVAILABLE)(
      "keeps a Git worktree nested under a Jujutsu root on the Git path",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const base = yield* fileSystem.realPath(
            yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-repository-identity-nested-" }),
          );
          const jjRoot = path.join(base, "outer");
          yield* fileSystem.makeDirectory(jjRoot, { recursive: true });
          yield* createJjRepo(jjRoot);
          yield* git(jjRoot, ["remote", "add", "origin", "git@github.com:T3Tools/outer.git"]);

          const nested = path.join(jjRoot, "nested");
          yield* fileSystem.makeDirectory(nested, { recursive: true });
          yield* git(nested, ["init"]);
          yield* git(nested, ["remote", "add", "origin", "git@github.com:T3Tools/nested.git"]);

          const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
          const identity = yield* resolver.resolve(nested);

          expect(identity?.canonicalKey).toBe("github.com/t3tools/nested");
        }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
    );
  },
);
