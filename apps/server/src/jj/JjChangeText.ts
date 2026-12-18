/**
 * Commit-message and toast text for jj stacked actions. Mirrors the private helpers in
 * `GitManager.ts`, which stays untouched; pull requests themselves go through `GitManager`.
 */
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  GitManagerError,
  type GitActionProgressEvent,
  type GitCommandError,
  type GitRunStackedActionResult,
  type GitStackedAction,
  type TextGenerationError,
} from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { SourceControlWritingStyleSettings } from "@t3tools/contracts/settings";
import { sanitizeFeatureBranchName } from "@t3tools/shared/git";
import {
  hasProjectSettingsOverrides,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import type { ChangeRequestTerminology } from "@t3tools/source-control-core/shared/definition";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  conventionalCommitsTextGenerationPolicy,
  customTextGenerationPolicy,
  repositoryConventionsTextGenerationPolicy,
} from "../textGeneration/TextGenerationPresets.ts";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

const SHORT_SHA_LENGTH = 7;
const TOAST_DESCRIPTION_MAX = 72;

export interface SourceControlTextGenerationSettings {
  readonly modelSelection: ModelSelection;
  readonly projectId: ProjectId | null;
  readonly style: SourceControlWritingStyleSettings;
}
type StripProgressContext<T> = T extends unknown ? Omit<T, "actionId" | "cwd" | "action"> : never;
export type GitActionProgressPayload = StripProgressContext<GitActionProgressEvent>;

export type JjChangeTextServices =
  | ServerSettings.ServerSettingsService
  | FileSystem.FileSystem
  | Path.Path
  | ProviderRegistry.ProviderRegistry
  | TextGeneration.TextGeneration;

type ExecuteGit = GitVcsDriver.GitVcsDriver["Service"]["execute"];

function limitContext(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n\n[truncated]`;
}

function shortenSha(sha: string | undefined): string | null {
  if (!sha) return null;
  return sha.slice(0, SHORT_SHA_LENGTH);
}

function truncateText(
  value: string | undefined,
  maxLength = TOAST_DESCRIPTION_MAX,
): string | undefined {
  if (!value) return undefined;
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return "...".slice(0, maxLength);
  return `${graphemePrefix(value, maxLength - 3).trimEnd()}...`;
}

function withDescription(title: string, description: string | undefined) {
  return description ? { title, description } : { title };
}

export function summarizeGitActionResult(
  result: Pick<GitRunStackedActionResult, "commit" | "push" | "pr">,
  terms: ChangeRequestTerminology,
): {
  title: string;
  description?: string;
} {
  if (result.pr.status === "created" || result.pr.status === "opened_existing") {
    const prNumber = result.pr.number ? ` #${result.pr.number}` : "";
    const title = `${result.pr.status === "created" ? "Created" : "Opened"} ${terms.shortLabel}${prNumber}`;
    return withDescription(title, truncateText(result.pr.title));
  }

  if (result.push.status === "pushed") {
    const shortSha = shortenSha(result.commit.commitSha);
    const branch = result.push.upstreamBranch ?? result.push.branch;
    const pushedCommitPart = shortSha ? ` ${shortSha}` : "";
    const branchPart = branch ? ` to ${branch}` : "";
    return withDescription(
      `Pushed${pushedCommitPart}${branchPart}`,
      truncateText(result.commit.subject),
    );
  }

  if (result.commit.status === "created") {
    const shortSha = shortenSha(result.commit.commitSha);
    const title = shortSha ? `Committed ${shortSha}` : "Committed changes";
    return withDescription(title, truncateText(result.commit.subject));
  }

  return { title: "Done" };
}

// A backstop for models that ignore the preset's lowercase instruction; acronyms and names like GitHub are left alone.
const CONVENTIONAL_CAPITALIZED_DESCRIPTION =
  /^([a-z]+(?:\([^)\n]*\))?!?: )([A-Z][a-z]*)(?![A-Za-z0-9])/;

function sanitizeCommitMessage(
  generated: { subject: string; body: string; branch?: string | undefined },
  conventionalCommits: boolean,
): { subject: string; body: string; branch?: string | undefined } {
  const rawSubject = generated.subject.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const trimmedSubject = rawSubject.replace(/[.]+$/g, "").trim();
  const subject = conventionalCommits
    ? trimmedSubject.replace(
        CONVENTIONAL_CAPITALIZED_DESCRIPTION,
        (_, prefix: string, word: string) => prefix + word.toLowerCase(),
      )
    : trimmedSubject;
  const safeSubject =
    subject
      .slice(0, 72)
      .replace(/[\uD800-\uDBFF]$/u, "")
      .trimEnd() || "Update project files";
  return {
    subject: safeSubject,
    body: generated.body.trim(),
    ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
  };
}

export interface CommitAndBranchSuggestion {
  subject: string;
  body: string;
  branch?: string | undefined;
  commitMessage: string;
}

export function isCommitAction(
  action: GitStackedAction,
): action is "commit" | "commit_push" | "commit_push_pr" {
  return action === "commit" || action === "commit_push" || action === "commit_push_pr";
}

function formatCommitMessage(subject: string, body: string): string {
  const trimmedBody = body.trim();
  return trimmedBody.length === 0 ? subject : `${subject}\n\n${trimmedBody}`;
}

function parseCustomCommitMessage(raw: string): { subject: string; body: string } | null {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) return null;
  const [firstLine, ...rest] = normalized.split("\n");
  const subject = firstLine?.trim() ?? "";
  if (subject.length === 0) return null;
  return {
    subject,
    // Drop blank lines around the body, but keep its first line's indentation (indented code).
    body: rest
      .join("\n")
      .replace(/^(?:[ \t]*\n)+/, "")
      .trimEnd(),
  };
}

const readRepositoryInstructions = Effect.fn("JjChangeText.readRepositoryInstructions")(
  function* (cwd: string, fileName: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.realPath(cwd);
    const instructionPath = yield* fileSystem.realPath(path.join(root, fileName));
    const relative = path.relative(root, instructionPath);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return "";
    const info = yield* fileSystem.stat(instructionPath);
    if (info.type !== "File" || info.size > ByteSize.bytes(20_000)) return "";
    return (yield* fileSystem.readFileString(instructionPath)).trim();
  },
  Effect.orElseSucceed(() => ""),
);

const readRecentCommitSubjects = (executeGit: ExecuteGit, cwd: string) =>
  executeGit({
    operation: "JjChangeText.readRecentCommitSubjects",
    cwd,
    args: [
      "log",
      "-n",
      "20",
      "--no-merges",
      "--no-show-signature",
      "--encoding=UTF-8",
      "--pretty=format:%s",
    ],
  }).pipe(
    Effect.map((result) =>
      result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    ),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );

const resolveStylePolicy = Effect.fn("JjChangeText.resolveStylePolicy")(function* (
  executeGit: ExecuteGit,
  cwd: string,
  settings: SourceControlTextGenerationSettings,
) {
  switch (settings.style.mode) {
    case "conventional_commits":
      return conventionalCommitsTextGenerationPolicy;
    case "custom":
      return customTextGenerationPolicy(
        settings.style.customInstructions
          ? {
              commitInstructions: settings.style.customInstructions,
              changeRequestInstructions: settings.style.customInstructions,
            }
          : {},
      );
    case "repo_conventions": {
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      const subjects = yield* readRecentCommitSubjects(executeGit, cwd);
      const agentInstructions = yield* readRepositoryInstructions(cwd, "AGENTS.md");
      const isClaudeWriter =
        settings.modelSelection.instanceId === "claudeAgent" ||
        (yield* providerRegistry.getProviders).some(
          (provider) =>
            provider.instanceId === settings.modelSelection.instanceId &&
            provider.driver === "claudeAgent",
        );
      const claudeInstructions = isClaudeWriter
        ? yield* readRepositoryInstructions(cwd, "CLAUDE.md")
        : "";
      const examples = [
        ...(subjects.length > 0
          ? [["Recent commit subjects from this repository:", ...subjects].join("\n")]
          : []),
        ...(agentInstructions ? [`Local AGENTS.md:\n${agentInstructions}`] : []),
        // CLAUDE.md is often a symlink or copy of AGENTS.md; skip the duplicate.
        ...(claudeInstructions && claudeInstructions !== agentInstructions
          ? [`Local CLAUDE.md:\n${claudeInstructions}`]
          : []),
      ].join("\n\n");
      if (!examples) return repositoryConventionsTextGenerationPolicy;
      return {
        ...repositoryConventionsTextGenerationPolicy,
        commitInstructions: `${repositoryConventionsTextGenerationPolicy.commitInstructions}\n\n${examples}`,
        changeRequestInstructions: `${repositoryConventionsTextGenerationPolicy.changeRequestInstructions}\n\n${examples}`,
      };
    }
  }
});

export const resolveCommitAndBranchSuggestion = Effect.fn("resolveCommitAndBranchSuggestion")(
  function* (input: {
    readonly cwd: string;
    readonly branch: string | null;
    readonly commitMessage?: string;
    /** When true, also produce a semantic feature branch name. */
    readonly includeBranch?: boolean;
    readonly filePaths?: readonly string[];
    readonly settings: SourceControlTextGenerationSettings;
    readonly executeGit: ExecuteGit;
    readonly prepareCommitContext: (
      cwd: string,
      filePaths?: readonly string[],
      options?: { readonly includePatch?: boolean },
    ) => Effect.Effect<GitVcsDriver.GitPreparedCommitContext | null, GitCommandError>;
  }): Effect.fn.Return<
    CommitAndBranchSuggestion | null,
    GitCommandError | TextGenerationError,
    JjChangeTextServices
  > {
    const textGeneration = yield* TextGeneration.TextGeneration;
    const customCommit = parseCustomCommitMessage(input.commitMessage ?? "");
    const context = yield* input.prepareCommitContext(input.cwd, input.filePaths, {
      includePatch: customCommit === null,
    });
    if (!context) return null;

    if (customCommit) {
      return {
        subject: customCommit.subject,
        body: customCommit.body,
        ...(input.includeBranch ? { branch: sanitizeFeatureBranchName(customCommit.subject) } : {}),
        commitMessage: formatCommitMessage(customCommit.subject, customCommit.body),
      };
    }

    const policy = yield* resolveStylePolicy(input.executeGit, input.cwd, input.settings);
    const generated = yield* textGeneration
      .generateCommitMessage({
        cwd: input.cwd,
        branch: input.branch,
        stagedSummary: limitContext(context.stagedSummary, 8_000),
        stagedPatch: limitContext(context.stagedPatch, 50_000),
        ...(input.includeBranch ? { includeBranch: true } : {}),
        ...(policy ? { policy } : {}),
        modelSelection: input.settings.modelSelection,
        projectId: input.settings.projectId,
      })
      .pipe(
        Effect.map((result) =>
          sanitizeCommitMessage(result, policy?.kind === "conventional_commits"),
        ),
      );

    return {
      subject: generated.subject,
      body: generated.body,
      ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
      commitMessage: formatCommitMessage(generated.subject, generated.body),
    };
  },
);

export const readProjectSettings = Effect.fnUntraced(function* (input: {
  readonly cwd: string;
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
}) {
  const serverSettingsService = yield* ServerSettings.ServerSettingsService;
  const settings = yield* serverSettingsService.getSettings;
  if (!hasProjectSettingsOverrides(settings)) {
    return { settings, projectId: input.projectId ?? null };
  }
  const threads = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  let projectId: ProjectId | null = null;
  if (input.threadId !== undefined && Option.isSome(threads)) {
    projectId = yield* threads.value.getThreadShell(input.threadId).pipe(
      Effect.map((thread) => thread?.projectId ?? null),
      Effect.orElseSucceed(() => null),
    );
  }
  projectId ??= input.projectId ?? null;
  if (projectId === null && Option.isSome(projects)) {
    projectId = yield* projects.value.findActiveByWorkspaceRoot(input.cwd).pipe(
      Effect.map((project) => Option.getOrNull(project)?.projectId ?? null),
      Effect.orElseSucceed(() => null),
    );
  }
  return { settings: resolveProjectSettings(settings, projectId).settings, projectId };
});

/** Environment settings with the acting project's overrides, resolved to the writer model and style. */
export const resolveTextGenerationSettings = Effect.fn("resolveTextGenerationSettings")(
  function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly threadId?: ThreadId | undefined;
    readonly projectId?: ProjectId | undefined;
  }): Effect.fn.Return<
    SourceControlTextGenerationSettings,
    GitManagerError,
    ServerSettings.ServerSettingsService | ProviderRegistry.ProviderRegistry
  > {
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    return yield* Effect.gen(function* () {
      const { settings: projectSettings, projectId } = yield* readProjectSettings(input);
      if (projectSettings.sourceControlWriterModelSelection === null) {
        return {
          modelSelection: projectSettings.textGenerationModelSelection,
          projectId,
          style: projectSettings.sourceControlWritingStyle,
        };
      }
      const providers = yield* providerRegistry.getProviders;
      return {
        modelSelection: ServerSettings.resolveSourceControlWriterModelSelection(
          projectSettings,
          providers,
          projectId,
        ),
        projectId,
        style: projectSettings.sourceControlWritingStyle,
      };
    }).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: input.operation,
            cwd: input.cwd,
            detail: "Failed to get server settings.",
            cause,
          }),
      ),
    );
  },
);
