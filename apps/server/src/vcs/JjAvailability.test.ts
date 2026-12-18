import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import {
  type VcsError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlDiscovery from "../sourceControl/SourceControlDiscovery.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as JjAvailability from "./JjAvailability.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";

import { describeJj } from "./testing/JjTestSupport.ts";

const versionOutput = (stdout: string, exitCode = 0): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(exitCode),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const spawnFailure = (input: VcsProcess.VcsProcessInput, code: string) =>
  new VcsProcessSpawnError({
    operation: input.operation,
    command: input.command,
    cwd: input.cwd,
    cause: Object.assign(new Error(`spawn jj ${code}`), { code }),
  });

/** Answers every `jj --version` with `reply`, counting how many probes reached the process. */
const scriptedVersionProcess = (
  reply: (
    input: VcsProcess.VcsProcessInput,
    call: number,
  ) => Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>,
) => {
  const calls = { count: 0 };
  const process = VcsProcess.VcsProcess.of({
    run: (input) =>
      Effect.suspend(() => {
        calls.count += 1;
        return reply(input, calls.count);
      }),
  });
  return { calls, process, layer: Layer.succeed(VcsProcess.VcsProcess, process) };
};

const makeAvailability = JjAvailability.makeJjAvailability.pipe(Effect.provide(NodeServices.layer));

describe("makeJjAvailability", () => {
  it.effect.each([
    { banner: "jj 0.46.0\n", expected: { _tag: "available", version: "0.46.0" } },
    {
      banner: "jj 0.46.0-7c41cdeb16b6b321c64e789a966b6adf723816a5\n",
      expected: { _tag: "available", version: "0.46.0" },
    },
    { banner: "jj 0.45.9\n", expected: { _tag: "unsupported-version", version: "0.45.9" } },
  ] as const)("reads $banner as $expected._tag", ({ banner, expected }) => {
    const scripted = scriptedVersionProcess(() => Effect.succeed(versionOutput(banner)));
    return Effect.gen(function* () {
      const availability = yield* makeAvailability;
      assert.deepStrictEqual(yield* availability("/repo"), expected);
    }).pipe(Effect.provide(scripted.layer));
  });

  it.effect.each([
    { failure: "ENOENT", expected: { _tag: "missing" } },
    { failure: "EACCES", expected: { _tag: "broken", detail: "jj could not be executed" } },
    {
      failure: "timeout",
      expected: { _tag: "broken", detail: "jj did not respond within 5 seconds" },
    },
  ] as const)(
    "reports a $failure probe as $expected._tag instead of failing",
    ({ failure, expected }) => {
      const scripted = scriptedVersionProcess((input) =>
        Effect.fail(
          failure === "timeout"
            ? new VcsProcessTimeoutError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                timeoutMs: 5_000,
              })
            : spawnFailure(input, failure),
        ),
      );
      return Effect.gen(function* () {
        const availability = yield* makeAvailability;
        assert.deepStrictEqual(yield* availability("/repo"), expected);
      }).pipe(Effect.provide(scripted.layer));
    },
  );

  it.effect.each(
    ["", "version wrapper is broken"].map((stderr) => [stderr || "no stderr", stderr] as const),
  )("reports a successful malformed executable as broken (%s)", ([, stderr]) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-jj-version-" });
      const executable = path.join(directory, "jj");
      yield* fileSystem.writeFileString(
        executable,
        `#!/bin/sh\nprintf '%s\\n' 'invalid version'\nprintf '%s' '${stderr}' >&2\n`,
      );
      yield* fileSystem.chmod(executable, 0o755);
      const process = yield* VcsProcess.VcsProcess;
      const availability = yield* JjAvailability.makeJjAvailability.pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => process.run({ ...input, command: executable }),
        }),
      );
      assert.deepStrictEqual(yield* availability(directory), {
        _tag: "broken",
        detail: stderr || "Jujutsu version probe returned an invalid version banner.",
      });
    }).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  );

  it.effect("probes once per repository no matter how many callers ask", () => {
    const scripted = scriptedVersionProcess(() => Effect.succeed(versionOutput("jj 0.46.0\n")));
    return Effect.gen(function* () {
      const availability = yield* makeAvailability;
      yield* Effect.all([availability("/repo"), availability("/other"), availability("/repo")], {
        concurrency: "unbounded",
      });

      assert.equal(scripted.calls.count, 2);
    }).pipe(Effect.provide(scripted.layer));
  });

  it.effect("caches an unusable result briefly, then re-probes and caches recovery", () => {
    const scripted = scriptedVersionProcess((input, call) =>
      call === 1
        ? Effect.fail(spawnFailure(input, "ENOENT"))
        : Effect.succeed(versionOutput("jj 0.46.0\n")),
    );
    return Effect.gen(function* () {
      const availability = yield* makeAvailability;
      const initial = yield* availability("/repo");
      assert.deepStrictEqual(initial, { _tag: "missing" });
      const repeated = yield* Effect.all(
        [availability("/repo"), availability("/repo"), availability("/repo")],
        { concurrency: "unbounded" },
      );
      for (const result of repeated) assert.deepStrictEqual(result, initial);
      assert.equal(scripted.calls.count, 1);
      yield* TestClock.adjust("29 seconds");
      assert.deepStrictEqual(yield* availability("/repo"), initial);
      assert.equal(scripted.calls.count, 1);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* availability("/repo"), {
        _tag: "available",
        version: "0.46.0",
      });
      yield* TestClock.adjust("1 minute");
      yield* availability("/repo");
      assert.equal(scripted.calls.count, 2);
    }).pipe(Effect.provide(scripted.layer));
  });

  it.effect("invalidates cached probes immediately for the rescanned process only", () => {
    const scripted = scriptedVersionProcess(() => Effect.succeed(versionOutput("jj 0.45.0\n")));
    return Effect.gen(function* () {
      const availability = yield* makeAvailability;
      yield* availability("/repo");
      JjAvailability.invalidateJjAvailability({ ...scripted.process });
      yield* availability("/repo");
      assert.equal(scripted.calls.count, 1);
      JjAvailability.invalidateJjAvailability(scripted.process);
      yield* availability("/repo");
      assert.equal(scripted.calls.count, 2);
    }).pipe(Effect.provide(scripted.layer));
  });

  it.effect("Settings discovery invalidates a missing probe before its TTL expires", () => {
    const scripted = scriptedVersionProcess((input, call) =>
      call === 1
        ? Effect.fail(spawnFailure(input, "ENOENT"))
        : Effect.succeed(versionOutput("jj 0.46.0\n")),
    );
    const discoveryLayer = Layer.effect(
      SourceControlProviderRegistry.SourceControlProviderRegistry,
      SourceControlProviderRegistry.makeWithProviders([]),
    ).pipe(
      Layer.provideMerge(TestSourceControlHost.layer()),
      Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
      Layer.provideMerge(VcsDriverRegistry.layer),
      Layer.provideMerge(scripted.layer),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-jj-availability-discovery-" }),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.gen(function* () {
      const availability = yield* JjAvailability.makeJjAvailability;
      assert.deepStrictEqual(yield* availability("/repo"), { _tag: "missing" });
      assert.equal(scripted.calls.count, 1);
      const discovery = yield* SourceControlDiscovery.make;
      yield* discovery.discover;
      assert.deepStrictEqual(yield* availability("/repo"), {
        _tag: "available",
        version: "0.46.0",
      });
      assert.equal(scripted.calls.count, 4);
    }).pipe(
      Effect.provide(discoveryLayer),
      Effect.provideService(SpawnExecutableResolution, (command) => `/usr/local/bin/${command}`),
    );
  });
});

describe("jjUnsupportedReason", () => {
  it("reports an actionable reason for every unusable repository and none for a usable one", () => {
    const reasonFor = (input: Parameters<typeof JjAvailability.jjUnsupportedReason>[0]) =>
      JjAvailability.jjUnsupportedReason(input);

    assert.include(
      reasonFor({ availability: { _tag: "available", version: "0.46.0" }, colocated: false }),
      "jj git colocation enable",
    );
    assert.include(
      reasonFor({ availability: { _tag: "missing" }, colocated: false }),
      "not found on the server’s PATH",
    );
    assert.isNotNull(reasonFor({ availability: { _tag: "missing" }, colocated: true }));
    assert.isNotNull(
      reasonFor({
        availability: { _tag: "unsupported-version", version: "0.41.0" },
        colocated: true,
      }),
    );
    assert.isNull(
      reasonFor({ availability: { _tag: "available", version: "0.46.0" }, colocated: true }),
    );
  });
});

describeJj("availability refresh with a real jj binary", () => {
  it.effect.each(["path", "mtime", "ttl", "removed"] as const)(
    "notices a previously usable binary becoming unusable (%s)",
    (change) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const resolve = yield* SpawnExecutableResolution;
        const platform = yield* HostProcess.Platform;
        const hostEnvironment = yield* HostProcess.Environment;
        const binary = yield* Effect.promise(async () => resolve("jj", platform, hostEnvironment));
        assert.isDefined(binary);
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-jj-probe-refresh-" });
        const executable = path.join(directory, "jj");
        const alternate = path.join(directory, "other-jj");
        const broken = path.join(directory, "broken");
        const script = `#!/bin/sh\nif [ -f '${broken}' ]; then echo 'broken installation' >&2; exit 1; fi\nexec '${binary}' "$@"\n`;
        yield* fs.writeFileString(executable, script);
        yield* fs.chmod(executable, 0o755);
        yield* fs.writeFileString(alternate, script);
        yield* fs.chmod(alternate, 0o755);
        const process = yield* VcsProcess.VcsProcess;
        const environment = { ...(yield* HostProcess.Environment) };
        let selected = executable;
        let calls = 0;
        let resolutions = 0;
        const availability = yield* JjAvailability.makeJjAvailability.pipe(
          Effect.provideService(HostProcess.Environment, environment),
          Effect.provideService(SpawnExecutableResolution, () => {
            resolutions += 1;
            return selected;
          }),
          Effect.provideService(VcsProcess.VcsProcess, {
            run: (input) => {
              calls += 1;
              return process.run({ ...input, command: selected });
            },
          }),
        );
        assert.equal((yield* availability(directory))._tag, "available");
        assert.equal((yield* availability(directory))._tag, "available");
        assert.equal(calls, 1);
        assert.equal(resolutions, 1);
        yield* fs.writeFileString(broken, "broken\n");
        if (change === "path") {
          selected = alternate;
          environment.PATH = directory;
        }
        if (change === "mtime") {
          const future = 4_000_000_000;
          yield* fs.utimes(executable, future, future);
        }
        if (change === "ttl") {
          assert.equal((yield* availability(directory))._tag, "available");
          yield* TestClock.adjust("5 minutes");
        }
        if (change === "removed") yield* fs.remove(executable);
        assert.equal(
          (yield* availability(directory))._tag,
          change === "removed" ? "missing" : "broken",
        );
        assert.equal(calls, 2);
        assert.equal(resolutions, change === "mtime" ? 1 : 2);
      }).pipe(Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  );
});
