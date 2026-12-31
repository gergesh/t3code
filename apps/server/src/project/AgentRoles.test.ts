import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as AgentRoles from "./AgentRoles.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(AgentRoles.layer),
  Layer.provideMerge(NodeServices.layer),
);

const checkoutWithRoles = Effect.fn("checkoutWithRoles")(function* (files: Record<string, string>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-agent-roles-" });
  const directory = path.join(cwd, ".agents", "roles");
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    yield* fileSystem.writeFileString(path.join(directory, name), text);
  }
  return cwd;
});

describe("parseAgentRoleFile", () => {
  it.each([
    ["Engineer.md", "body", "file name must be lowercase"],
    ["qa.md", "---\nname: tester\n---\nbody", "must match the file name"],
    ["qa.md", "---\nruntime_mode: autopilot\n---\nbody", "runtime_mode: autopilot"],
    ["qa.md", "---\nallow: [Not A Role]\n---\nbody", "not role names"],
    ["qa.md", "---\n- a\n- b\n---\nbody", "must be a YAML mapping"],
    ["qa.md", "---\ntools: [3, '']\n---\nbody", "`tools` must be a list of names"],
    ["qa.md", "---\nskills: [adapt-app, 3]\n---\nbody", "`skills` must be a list of skill names"],
    ["qa.md", "---\nskills: {adapt-app: on}\n---\nbody", "`skills` must be a list of skill names"],
  ])("rejects %s with %j", (file, text, problem) => {
    const result = AgentRoles.parseAgentRoleFile(file, text);
    expect("problem" in result && result.problem).toContain(problem);
  });

  it("reads the profile, ignores other tools' keys, and keeps the body as the brief", () => {
    expect(
      AgentRoles.parseAgentRoleFile(
        "engineer.md",
        "---\nname: engineer\ntitle: Engineer\nprovider: codex\nmodel: gpt-6.2-sol\nruntime_mode: auto-accept-edits\nallow: ['@reviewer', qa]\nskills: [adapt-app]\ntools: [delegate_task, 't3_thread_*']\ncolor: red\n---\n\nYou build the app.\n",
      ),
    ).toEqual({
      role: {
        name: "engineer",
        title: "Engineer",
        provider: "codex",
        model: "gpt-6.2-sol",
        runtimeMode: "auto-accept-edits",
        allow: ["reviewer", "qa"],
        tools: ["delegate_task", "t3_thread_*"],
        skills: ["adapt-app"],
        instructions: "You build the app.",
      },
    });
    // No `skills` keeps every skill; an empty list keeps none; one name alone is a list.
    expect(AgentRoles.parseAgentRoleFile("qa.md", "---\ntitle: QA\n---\nx")).not.toHaveProperty(
      "role.skills",
    );
    expect(AgentRoles.parseAgentRoleFile("qa.md", "---\nskills: []\n---\nx")).toMatchObject({
      role: { skills: [] },
    });
    expect(AgentRoles.parseAgentRoleFile("qa.md", "---\nskills: test-app\n---\nx")).toMatchObject({
      role: { skills: ["test-app"] },
    });
    expect(AgentRoles.parseAgentRoleFile("qa.md", "Just a brief.")).toEqual({
      role: { name: "qa", title: "qa", instructions: "Just a brief." },
    });
  });
});

describe("roleSkillSwitches", () => {
  const discovered = ["adapt-app", "Studio-Build", "seo-audit", "test-app"];

  it("turns every other skill off and the role's own on", () => {
    expect(
      AgentRoles.roleSkillSwitches({
        listed: ["studio-build", "test-app", "ghost-skill"],
        discovered,
        disabled: [],
      }),
    ).toEqual({
      off: ["adapt-app", "seo-audit"],
      on: ["Studio-Build", "test-app"],
      unknown: ["ghost-skill"],
    });
  });

  it("keeps a skill the user turned off, off", () => {
    const switches = AgentRoles.roleSkillSwitches({
      listed: ["test-app", "adapt-app"],
      discovered,
      disabled: ["TEST-APP"],
    });
    expect(switches.on).toEqual(["adapt-app"]);
  });

  it("turns every skill off for an empty list", () => {
    expect(AgentRoles.roleSkillSwitches({ listed: [], discovered, disabled: [] })).toEqual({
      off: discovered,
      on: [],
      unknown: [],
    });
  });
});

describe("roleToolAllowed", () => {
  it.each([
    [undefined, "schedule_task", true],
    [["delegate_task"], "delegate_task", true],
    [["delegate_task"], "delegate_task_status", false],
    [["t3_thread_*"], "t3_thread_read", true],
    [["t3_thread_*"], "t3_project_list", false],
    [[], "delegate_task", false],
  ] as const)("%j allows %s: %s", (patterns, tool, allowed) => {
    expect(AgentRoles.roleToolAllowed(patterns, tool)).toBe(allowed);
  });
});

describe("roleNameFromTags", () => {
  it.each([
    [undefined, undefined],
    [["bug", "urgent"], undefined],
    [["role:Not A Role", "role:qa", "role:other"], "qa"],
  ])("%j names %s", (tags, expected) => {
    expect(AgentRoles.roleNameFromTags(tags)).toBe(expected);
  });
});

describe("resolveRequestedRole", () => {
  const role = (name: string, allow?: ReadonlyArray<string>): AgentRoles.AgentRole => ({
    name,
    title: name,
    instructions: "",
    ...(allow ? { allow } : {}),
  });
  const roles = [role("producer", ["engineer"]), role("engineer", []), role("qa")];

  it.each([
    [undefined, "@engineer", "engineer"],
    ["producer", "engineer", "engineer"],
    ["qa", "producer", "producer"],
    ["producer", "qa", "may hand work only to @engineer, not @qa"],
    ["engineer", "qa", "@engineer may not hand work to other roles"],
    [undefined, "designer", 'Role "designer" is not defined'],
  ])("caller %s asking for %s gives %s", (caller, requested, expected) => {
    const result = AgentRoles.resolveRequestedRole({
      roles,
      caller: roles.find((candidate) => candidate.name === caller),
      requested,
    });
    expect("role" in result ? result.role.name : result.problem).toContain(expected);
  });
});

describe("withRoleBrief", () => {
  it("puts the brief and the way to hand work on, then the prompt", () => {
    const prompt = AgentRoles.withRoleBrief(
      { name: "qa", title: "QA", allow: ["engineer"], instructions: "Break it." },
      "Test the login.",
    );
    expect(prompt).toContain("## Your role: @qa (QA)");
    expect(prompt).toContain("You may delegate to @engineer.");
    expect(prompt.endsWith("Break it.\n\n---\n\nTest the login.")).toBe(true);
  });
});

it.layer(layerTest)("AgentRoles", (it) => {
  it.effect("lists valid roles and reports broken files and unknown reach as problems", () =>
    Effect.gen(function* () {
      const cwd = yield* checkoutWithRoles({
        "producer.md": "---\nallow: [engineer, designer]\n---\nShip one app.",
        "engineer.md": "Build it.",
        "broken.md": "---\nruntime_mode: [\n---\n",
        "notes.txt": "ignored",
      });
      const agentRoles = yield* AgentRoles.AgentRoles;

      const catalog = yield* agentRoles.list(cwd);

      expect(catalog.roles.map((role) => role.name)).toEqual(["engineer", "producer"]);
      expect(catalog.problems.map((problem) => problem.file)).toEqual([
        ".agents/roles/broken.md",
        ".agents/roles/producer.md",
      ]);
      expect(catalog.problems[1]?.message).toContain("designer");
      expect((yield* agentRoles.get(cwd, "engineer"))?.instructions).toBe("Build it.");
      expect(yield* agentRoles.get(cwd, "../engineer")).toBeUndefined();
      expect(yield* agentRoles.list(`${cwd}/missing`)).toEqual({ roles: [], problems: [] });
    }),
  );
});
