import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as JjProcess from "./JjProcess.ts";
import type * as VcsProcess from "./VcsProcess.ts";

const GLOBAL_ARGS = [
  "--no-pager",
  "--color=never",
  "--quiet",
  "--config",
  "git.abandon-unreachable-commits=false",
];

const NON_INTERACTIVE_FETCH_ENV = {
  CUSTOM: "preserved",
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
};

const output = (
  overrides: Partial<VcsProcess.VcsProcessOutput> = {},
): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout: "",
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
  ...overrides,
});

const failed = (stderr: string) => output({ exitCode: ChildProcessSpawner.ExitCode(1), stderr });

/** Records every invocation and answers with the scripted reply for its position. */
const scriptedProcess = (
  reply: (
    input: VcsProcess.VcsProcessInput,
    callIndex: number,
  ) => VcsProcess.VcsProcessOutput = () => output(),
) => {
  const calls: VcsProcess.VcsProcessInput[] = [];
  const process: VcsProcess.VcsProcess["Service"] = {
    run: (input) =>
      Effect.sync(() => {
        calls.push(input);
        return reply(input, calls.length - 1);
      }),
  };
  return { calls, process };
};

describe("jjCommand", () => {
  it.effect("puts the abandon guard and per-call config before every command", () =>
    Effect.gen(function* () {
      const { calls, process } = scriptedProcess();
      yield* JjProcess.jjCommand(process, "test.read", "/repo", ["log", "-r", "@"], {
        config: [["ui.editor", "false"]],
        ignoreWorkingCopy: true,
      });
      yield* JjProcess.jjCommand(process, "test.write", "/repo", ["git", "fetch"]);

      assert.deepStrictEqual(
        calls.map((call) => ({ command: call.command, cwd: call.cwd, args: call.args })),
        [
          {
            command: "jj",
            cwd: "/repo",
            args: [
              ...GLOBAL_ARGS,
              "--config",
              "ui.editor=false",
              "--ignore-working-copy",
              "log",
              "-r",
              "@",
            ],
          },
          { command: "jj", cwd: "/repo", args: [...GLOBAL_ARGS, "git", "fetch"] },
        ],
      );
    }),
  );

  it.effect.each(["fetch", "push"])(
    "preserves Git's authentication policy for git %s, including retries",
    (command) =>
      Effect.gen(function* () {
        const { calls, process } = scriptedProcess((_input, callIndex) =>
          callIndex === 0 ? failed("Error: The working copy is stale.") : output(),
        );
        yield* JjProcess.jjCommand(process, "test.remote", "/repo", ["git", command], {
          env: { CUSTOM: "preserved", GIT_TERMINAL_PROMPT: "1" },
        });

        const remoteCalls = calls.filter((call) => call.args.includes(command));
        assert.equal(remoteCalls.length, 2);
        for (const call of remoteCalls) {
          assert.deepStrictEqual(
            call.env,
            command === "fetch"
              ? NON_INTERACTIVE_FETCH_ENV
              : { CUSTOM: "preserved", GIT_TERMINAL_PROMPT: "1" },
          );
        }
      }),
  );

  it.effect.each([
    { stderr: "Error: Revision `missing` doesn't exist", readingChange: true, kind: "not-found" },
    { stderr: "Error: Function `trnk` doesn't exist", readingChange: true, kind: "command-failed" },
    {
      stderr: 'Error: There is no jj repo in "/repo"',
      readingChange: true,
      kind: "command-failed",
    },
    { stderr: 'Error: There is no jj repo in "/repo"', readingChange: false, kind: "not-found" },
    { stderr: "Error: authentication failed", readingChange: true, kind: "authentication" },
  ] as const)(
    "classifies $stderr (readingChange: $readingChange) as $kind",
    ({ stderr, readingChange, kind }) =>
      Effect.gen(function* () {
        const { process } = scriptedProcess(() => failed(stderr));
        const error = yield* JjProcess.jjCommand(
          process,
          "JjVcsDriver.changeAt",
          "/repo",
          ["log", "-r", "@"],
          { readingChange },
        ).pipe(Effect.flip);
        assert.equal(error._tag === "VcsProcessExitError" ? error.failureKind : error._tag, kind);
      }),
  );

  it.effect("updates a stale workspace and retries the command exactly once", () =>
    Effect.gen(function* () {
      const { calls, process } = scriptedProcess((_input, callIndex) =>
        callIndex === 0
          ? failed("Error: The working copy is stale (not updated since operation abc).")
          : output({ stdout: callIndex === 2 ? "recovered" : "" }),
      );
      const result = yield* JjProcess.jjCommand(process, "test.stale", "/repo", ["status"]);

      assert.equal(result.stdout, "recovered");
      assert.deepStrictEqual(
        calls.map((call) => call.args.slice(GLOBAL_ARGS.length).join(" ")),
        ["status", "workspace update-stale", "status"],
      );
    }),
  );

  it.effect("propagates a second stale failure instead of retrying again", () =>
    Effect.gen(function* () {
      const { calls, process } = scriptedProcess(() => failed("Error: The working copy is stale."));
      const error = yield* JjProcess.jjCommand(process, "test.stale", "/repo", ["status"]).pipe(
        Effect.flip,
      );

      assert.equal(error._tag, "VcsProcessExitError");
      assert.equal(calls.length, 3);
    }),
  );
});

describe("colocatedGitCommand", () => {
  it.effect.each(["fetch", "push"])("preserves Git's authentication policy for raw %s", (command) =>
    Effect.gen(function* () {
      const { calls, process } = scriptedProcess();
      yield* JjProcess.colocatedGitCommand(
        process,
        "test.remote",
        { gitDir: "/repo/.git", cwd: "/repo" },
        [command, "origin"],
        { env: { CUSTOM: "preserved", GIT_TERMINAL_PROMPT: "1" } },
      );
      assert.deepStrictEqual(
        calls[0]?.env,
        command === "fetch"
          ? NON_INTERACTIVE_FETCH_ENV
          : { CUSTOM: "preserved", GIT_TERMINAL_PROMPT: "1" },
      );
    }),
  );

  it.effect("always passes an explicit git directory and spawns in the given cwd", () =>
    Effect.gen(function* () {
      const { calls, process } = scriptedProcess();
      yield* JjProcess.colocatedGitCommand(
        process,
        "test.git",
        { gitDir: "/repo/.git", workTree: "/ws", cwd: "/ws" },
        ["check-ignore", "--stdin"],
      );

      assert.equal(calls[0]?.command, "git");
      assert.deepStrictEqual(calls[0]?.args, [
        "--git-dir",
        "/repo/.git",
        "--work-tree",
        "/ws",
        "check-ignore",
        "--stdin",
      ]);
      assert.equal(calls[0]?.cwd, "/ws");
      assert.equal(calls[0]?.spawnCwd, undefined);
    }),
  );
});
