import {
  GitManagerError,
  type GitCommandError,
  type GitActionProgressEvent,
  type GitRunStackedActionResult,
  type GitStackedAction,
  type GitManagerServiceError,
  type ModelSelection,
  type ProjectId,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type SourceControlWritingStyleSettings,
  type TextGenerationError,
  type ThreadId,
  type ChangeRequest,
} from "@t3tools/contracts";
import {
  historicalMessage,
  renderHistory,
  limitCommandOutput,
  selectHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Arr from "effect/Array";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import {
  hasProjectSettingsOverrides,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { sanitizeBranchFragment, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import type { ChangeRequestTerminology } from "@t3tools/source-control-core/shared/definition";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  conventionalCommitsTextGenerationPolicy,
  customTextGenerationPolicy,
  repositoryConventionsTextGenerationPolicy,
} from "../textGeneration/TextGenerationPresets.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { extractBranchNameFromRemoteRef } from "../git/remoteRefs.ts";
import { graphemePrefix } from "../utils/graphemePrefix.ts";

const SHORT_SHA_LENGTH = 7;
const TOAST_DESCRIPTION_MAX = 72;
const PR_THREAD_CONTEXT_BYTES = 16_000;
const NO_THREAD_CONTEXT = { history: undefined, producedBy: undefined };

export interface SourceControlTextGenerationSettings {
  readonly modelSelection: ModelSelection;
  readonly projectId: ProjectId | null;
  readonly style: SourceControlWritingStyleSettings;
}
type StripProgressContext<T> = T extends any ? Omit<T, "actionId" | "cwd" | "action"> : never;
export type GitActionProgressPayload = StripProgressContext<GitActionProgressEvent>;
type GitActionProgressEmitter = (event: GitActionProgressPayload) => Effect.Effect<void, never>;
interface OpenPrInfo {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
}

export interface PullRequestInfo extends OpenPrInfo, PullRequestHeadRemoteInfo {
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  closedAt?: string | null;
  mergedAt?: string | null;
  updatedAt: Option.Option<DateTime.Utc>;
  headSha?: string | undefined;
}

export interface ResolvedPullRequest {
  number: number;
  title: string;
  url: string;
  baseBranch: string;
  headBranch: string;
  state: "open" | "closed" | "merged";
}

export interface PullRequestHeadRemoteInfo {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}

export interface BranchHeadContext {
  localBranch: string;
  headBranch: string;
  headSelectors: ReadonlyArray<string>;
  preferredHeadSelector: string;
  remoteName: string | null;
  headRemoteUrlKey: string | null;
  targetRemoteUrlKey: string | null;
  headRepositoryNameWithOwner: string | null;
  headRepositoryOwnerLogin: string | null;
  isCrossRepository: boolean;
}

export function pullRequestRepositoryKey(value: string): string | null {
  const repositoryUrl = sourceControlDefinitions.parseChangeRequestUrl(value)?.link.repositoryUrl;
  return repositoryUrl === undefined
    ? null
    : sourceControlDefinitions.repositoryKeyFromRemote(repositoryUrl);
}

export function normalizePullRequestReference(reference: string): string {
  const trimmed = reference.trim();
  const hashNumber = /^#(\d+)$/.exec(trimmed);
  return hashNumber?.[1] ?? trimmed;
}

export function toResolvedPullRequest(pr: {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  state?: "open" | "closed" | "merged";
}): ResolvedPullRequest {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    baseBranch: pr.baseRefName,
    headBranch: pr.headRefName,
    state: pr.state ?? "open",
  };
}

// Both names `resolvePullRequestWorktreeLocalBranchName` gives a fork pull request's branch.
export function isPullRequestWorktreeLocalBranchName(branch: string): boolean {
  return /^t3code[/-]pr-\d+[/-]/u.test(branch);
}

export function resolvePullRequestWorktreeLocalBranchName(
  pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
  localBranches: ReadonlySet<string>,
): string {
  if (!pullRequest.isCrossRepository) {
    return pullRequest.headBranch;
  }

  const sanitizedHeadBranch = sanitizeBranchFragment(pullRequest.headBranch).trim();
  const suffix = sanitizedHeadBranch.length > 0 ? sanitizedHeadBranch : "head";
  // Git cannot create a ref whose path is a parent or child of an existing one (`t3code` blocks `t3code/...`).
  const isCreatable = (name: string) =>
    !name
      .split("/")
      .slice(0, -1)
      .some((_, index, segments) => localBranches.has(segments.slice(0, index + 1).join("/"))) &&
    ![...localBranches].some((branch) => branch.startsWith(`${name}/`));
  const preferred = `t3code/pr-${pullRequest.number}/${suffix}`;
  if (isCreatable(preferred)) {
    return preferred;
  }
  const flat = `t3code-pr-${pullRequest.number}-${suffix.replaceAll("/", "-")}`;
  for (let attempt = 1; ; attempt++) {
    const candidate = attempt === 1 ? flat : `${flat}-${attempt}`;
    if (isCreatable(candidate)) {
      return candidate;
    }
  }
}

function parseRepositoryNameWithOwnerFromRemoteUrl(
  url: string | null,
  provider?: Pick<
    SourceControlProvider.SourceControlProvider["Service"],
    "repositoryNameFromRemoteUrl"
  >,
): string | null {
  const trimmed = url?.trim() ?? "";
  if (trimmed.length === 0) return null;
  return (
    provider?.repositoryNameFromRemoteUrl?.(trimmed) ??
    SourceControlProvider.repositoryPathFromRemoteUrl(trimmed)
  );
}

function parseRepositoryOwnerLogin(nameWithOwner: string | null): string | null {
  const trimmed = nameWithOwner?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  // The first segment only: a nested path's owner is its top-level group. The full path
  // distinguishes subgroups.
  const [ownerLogin] = trimmed.split("/");
  const normalizedOwnerLogin = ownerLogin?.trim() ?? "";
  return normalizedOwnerLogin.length > 0 ? normalizedOwnerLogin : null;
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalRepositoryNameWithOwner(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

function normalizeOptionalOwnerLogin(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

function resolveHeadRepositoryNameWithOwner(pr: PullRequestHeadRemoteInfo) {
  return normalizeOptionalString(pr.headRepositoryNameWithOwner);
}

interface PullRequestHeadIdentity {
  readonly repositoryNameWithOwner: string | null;
  readonly ownerLogin: string | null;
}

function resolveExpectedHeadIdentity(
  headContext: Pick<BranchHeadContext, "headRepositoryNameWithOwner" | "headRepositoryOwnerLogin">,
): PullRequestHeadIdentity {
  const repositoryNameWithOwner = normalizeOptionalRepositoryNameWithOwner(
    headContext.headRepositoryNameWithOwner,
  );
  return {
    repositoryNameWithOwner,
    ownerLogin:
      normalizeOptionalOwnerLogin(headContext.headRepositoryOwnerLogin) ??
      parseRepositoryOwnerLogin(repositoryNameWithOwner),
  };
}

function resolvePullRequestHeadIdentity(pr: PullRequestInfo): PullRequestHeadIdentity {
  const repositoryNameWithOwner = normalizeOptionalRepositoryNameWithOwner(
    resolveHeadRepositoryNameWithOwner(pr),
  );
  return {
    repositoryNameWithOwner,
    ownerLogin:
      normalizeOptionalOwnerLogin(pr.headRepositoryOwnerLogin) ??
      parseRepositoryOwnerLogin(repositoryNameWithOwner),
  };
}

export function matchesBranchHeadContext(
  pr: PullRequestInfo,
  headContext: Pick<
    BranchHeadContext,
    "headBranch" | "headRepositoryNameWithOwner" | "headRepositoryOwnerLogin" | "isCrossRepository"
  >,
): boolean {
  if (pr.headRefName !== headContext.headBranch) {
    return false;
  }

  const expectedHead = resolveExpectedHeadIdentity(headContext);
  const pullRequestHead = resolvePullRequestHeadIdentity(pr);
  // A same-repo PR's head is the repository the host listed it from; the remote URL may
  // still carry that repository's name from before a rename.
  const isSameRepository = !headContext.isCrossRepository && pr.isCrossRepository === false;

  if (expectedHead.repositoryNameWithOwner) {
    if (pullRequestHead.repositoryNameWithOwner && !isSameRepository) {
      if (expectedHead.repositoryNameWithOwner !== pullRequestHead.repositoryNameWithOwner) {
        return false;
      }
    }
    if (expectedHead.ownerLogin && pullRequestHead.ownerLogin) {
      if (expectedHead.ownerLogin !== pullRequestHead.ownerLogin) {
        return false;
      }
    }
  }

  if (expectedHead.ownerLogin && pullRequestHead.ownerLogin) {
    if (expectedHead.ownerLogin !== pullRequestHead.ownerLogin) {
      return false;
    }
  }

  if (headContext.isCrossRepository) {
    if (pr.isCrossRepository === false) {
      return false;
    }
    if (
      (expectedHead.repositoryNameWithOwner || expectedHead.ownerLogin) &&
      !pullRequestHead.repositoryNameWithOwner &&
      !pullRequestHead.ownerLogin
    ) {
      return false;
    }
    return true;
  }

  if (pr.isCrossRepository === true) {
    if (
      (!expectedHead.repositoryNameWithOwner && !expectedHead.ownerLogin) ||
      (!pullRequestHead.repositoryNameWithOwner && !pullRequestHead.ownerLogin)
    ) {
      return false;
    }
  }

  return true;
}

export function toPullRequestInfo(summary: ChangeRequest): PullRequestInfo {
  return {
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    ...(summary.headSha !== undefined ? { headSha: summary.headSha } : {}),
    state: summary.state ?? "open",
    ...(summary.isDraft === true ? { isDraft: true } : {}),
    closedAt: summary.closedAt ?? null,
    mergedAt: summary.mergedAt ?? null,
    updatedAt: summary.updatedAt,
    ...(summary.isCrossRepository !== undefined
      ? { isCrossRepository: summary.isCrossRepository }
      : {}),
    ...(summary.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: summary.headRepositoryNameWithOwner }
      : {}),
    ...(summary.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: summary.headRepositoryOwnerLogin }
      : {}),
  };
}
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
  generated: {
    subject: string;
    body: string;
    branch?: string | undefined;
  },
  conventionalCommits: boolean,
): {
  subject: string;
  body: string;
  branch?: string | undefined;
} {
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

export function formatCommitMessage(subject: string, body: string): string {
  const trimmedBody = body.trim();
  if (trimmedBody.length === 0) {
    return subject;
  }
  return `${subject}\n\n${trimmedBody}`;
}

export function parseCustomCommitMessage(raw: string): { subject: string; body: string } | null {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return null;
  }

  const [firstLine, ...rest] = normalized.split("\n");
  const subject = firstLine?.trim() ?? "";
  if (subject.length === 0) {
    return null;
  }

  return {
    subject,
    // Drop blank lines around the body, but keep its first line's indentation (indented code).
    body: rest
      .join("\n")
      .replace(/^(?:[ \t]*\n)+/, "")
      .trimEnd(),
  };
}

// A branch remote of "." tracks another local branch, which no change request can have as its head.
export function publishedRemoteName(branchRemote: string | null): string | null {
  return branchRemote === "." ? null : branchRemote;
}

export function headBranchProbe(
  provider: SourceControlProvider.SourceControlProvider["Service"],
  headSelectors: ReadonlyArray<string>,
  state: "open" | "all",
  ownerHeadSelector?: string,
) {
  return (
    provider.headBranchProbe?.({ headSelectors, state, ownerHeadSelector }) ?? {
      headSelectors,
      limit: state === "open" ? 1 : 20,
    }
  );
}
function appendUnique(values: string[], next: string | null | undefined): void {
  const trimmed = next?.trim() ?? "";
  if (trimmed.length === 0 || values.includes(trimmed)) {
    return;
  }
  values.push(trimmed);
}

/** Every service the shared step needs; the caller discharges them from its own context. */
export type ChangeRequestStepServices =
  | SecureRandom.SecureRandom
  | ServerSettings.ServerSettingsService
  | FileSystem.FileSystem
  | Path.Path
  | ProviderRegistry.ProviderRegistry
  | SourceControlProviderRegistry.SourceControlProviderRegistry
  | TextGeneration.TextGeneration
  | ProjectionStore.ProjectionStoreV2;

type ExecuteGit = GitVcsDriver.GitVcsDriver["Service"]["execute"];

/** A git config read that reports a missing key and a failed read alike as `null`. */
type ReadConfigValue = (cwd: string, key: string) => Effect.Effect<string | null, never>;

type ReadRemoteUrl = (cwd: string, remoteName: string) => Effect.Effect<string | null, never>;

// A remote can list several URLs (a second push URL); the first is the fetch URL.
const remoteUrlReader =
  (executeGit: ExecuteGit): ReadRemoteUrl =>
  (cwd, remoteName) =>
    executeGit({
      operation: "GitManager.readRemoteUrl",
      cwd,
      args: ["config", "--get-all", `remote.${remoteName}.url`],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => result.stdout.split("\n", 1)[0]?.trim() || null),
      Effect.orElseSucceed(() => null),
    );

const readRepositoryInstructions = Effect.fn("GitManager.readRepositoryInstructions")(
  function* (cwd: string, fileName: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.realPath(cwd);
    const instructionPath = yield* fileSystem.realPath(path.join(root, fileName));
    const relative = path.relative(root, instructionPath);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
      return "";
    }
    const info = yield* fileSystem.stat(instructionPath);
    if (info.type !== "File" || info.size > ByteSize.bytes(20_000)) {
      return "";
    }
    return (yield* fileSystem.readFileString(instructionPath)).trim();
  },
  Effect.orElseSucceed(() => ""),
);

const readRecentCommitSubjects = (
  executeGit: ExecuteGit,
  cwd: string,
): Effect.Effect<ReadonlyArray<string>> =>
  executeGit({
    operation: "GitManager.readRecentCommitSubjects",
    cwd,
    args: ["log", "-n", "20", "--no-merges", "--no-show-signature", "--pretty=format:%s"],
  }).pipe(
    Effect.map((result) =>
      result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    ),
    Effect.orElseSucceed(() => []),
  );

const resolveStylePolicy = Effect.fn("GitManager.resolveStylePolicy")(function* (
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
      if (!examples) {
        return repositoryConventionsTextGenerationPolicy;
      }
      return {
        ...repositoryConventionsTextGenerationPolicy,
        commitInstructions: `${repositoryConventionsTextGenerationPolicy.commitInstructions}\n\n${examples}`,
        changeRequestInstructions: `${repositoryConventionsTextGenerationPolicy.changeRequestInstructions}\n\n${examples}`,
      };
    }
  }
});

const resolveRemoteRepositoryContext = Effect.fn("resolveRemoteRepositoryContext")(function* (
  readRemoteUrl: ReadRemoteUrl,
  cwd: string,
  remoteName: string | null,
) {
  if (!remoteName) {
    return {
      remoteUrl: null,
      remoteUrlKey: null,
      repositoryNameWithOwner: null,
      ownerLogin: null,
    };
  }

  const remoteUrl = yield* readRemoteUrl(cwd, remoteName);
  let repositoryNameWithOwner = parseRepositoryNameWithOwnerFromRemoteUrl(remoteUrl);
  const knownKind =
    remoteUrl === null ? undefined : sourceControlDefinitions.recognizeRemote(remoteUrl)?.kind;
  // A URL path the generic parser can't settle (a mount, percent escapes, or a known host's own
  // spelling such as TanStack Source's `@owner`) is the host's to read.
  if (
    remoteUrl !== null &&
    /^https?:\/\//iu.test(remoteUrl) &&
    ((repositoryNameWithOwner?.split("/").length ?? 0) > 2 ||
      repositoryNameWithOwner?.includes("%") ||
      (knownKind !== undefined && knownKind !== "unknown"))
  ) {
    const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
    const kind = knownKind;
    const provider =
      kind === undefined
        ? undefined
        : yield* (kind === "unknown" ? providers.resolve({ cwd }) : providers.get(kind)).pipe(
            Effect.orElseSucceed(() => undefined),
          );
    repositoryNameWithOwner = parseRepositoryNameWithOwnerFromRemoteUrl(remoteUrl, provider);
  }
  return {
    remoteUrl,
    remoteUrlKey: remoteUrl ? sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl) : null,
    repositoryNameWithOwner,
    ownerLogin: parseRepositoryOwnerLogin(repositoryNameWithOwner),
  };
});

const resolveHeadAndOriginContexts = (
  readRemoteUrl: ReadRemoteUrl,
  cwd: string,
  remoteName: string | null,
) =>
  remoteName === "origin"
    ? resolveRemoteRepositoryContext(readRemoteUrl, cwd, "origin").pipe(
        Effect.map((origin) => [origin, origin] as const),
      )
    : Effect.all(
        [
          resolveRemoteRepositoryContext(readRemoteUrl, cwd, remoteName),
          resolveRemoteRepositoryContext(readRemoteUrl, cwd, "origin"),
        ],
        { concurrency: "unbounded" },
      );

// Whether the remote's host creates change requests in this remote's repository. A host's tools
// can let configuration, such as gh's default repository, name another one.
const targetsRemote = Effect.fn("targetsRemote")(function* (
  cwd: string,
  remoteName: string,
  remote: { readonly remoteUrl: string | null; readonly repositoryNameWithOwner: string | null },
) {
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const provider =
    remote.remoteUrl === null ? null : sourceControlDefinitions.recognizeRemote(remote.remoteUrl);
  if (remote.remoteUrl === null || provider === null) return true;
  const context = { provider, remoteName, remoteUrl: remote.remoteUrl };
  const handle = yield* sourceControlProviders
    .resolveHandle({ cwd, context })
    .pipe(Effect.orElseSucceed(() => null));
  const createsChangeRequestsIn = handle?.provider.createsChangeRequestsIn;
  if (createsChangeRequestsIn === undefined) return true;
  return yield* createsChangeRequestsIn({
    cwd,
    context: handle?.context ?? context,
    repository: remote.repositoryNameWithOwner,
  });
});

/** Reads a caller can serve from its own per-lookup cache instead of asking Git again. */
export interface HeadContextReads {
  readonly remoteUrl: ReadRemoteUrl;
  /** Empty when the remotes cannot be read. */
  readonly remoteNames: (cwd: string) => Effect.Effect<ReadonlyArray<string>, never>;
}

export const resolveBranchHeadContext = Effect.fn("resolveBranchHeadContext")(function* (
  readConfigValue: ReadConfigValue,
  executeGit: ExecuteGit,
  cwd: string,
  details: { branch: string; upstreamRef: string | null; remoteName?: string },
  cachedReads?: HeadContextReads,
) {
  const branchRemote =
    details.remoteName ?? (yield* readConfigValue(cwd, `branch.${details.branch}.remote`));
  const remoteName = publishedRemoteName(branchRemote);
  const headBranchFromUpstream =
    details.upstreamRef && branchRemote !== "."
      ? extractBranchNameFromRemoteRef(details.upstreamRef, { remoteName })
      : "";
  const headBranch = headBranchFromUpstream.length > 0 ? headBranchFromUpstream : details.branch;
  const shouldProbeLocalBranchSelector =
    headBranchFromUpstream.length === 0 || headBranch === details.branch;

  const readRemoteNames =
    cachedReads?.remoteNames ??
    ((remoteCwd: string) =>
      executeGit({
        operation: "GitManager.resolveBranchHeadContext.remotes",
        cwd: remoteCwd,
        args: ["remote"],
        timeoutMs: 5_000,
      }).pipe(
        Effect.map((result) => result.stdout.split("\n").filter((name) => name.trim().length > 0)),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      ));
  const [remoteRepository, originRepository] = yield* resolveHeadAndOriginContexts(
    cachedReads?.remoteUrl ?? remoteUrlReader(executeGit),
    cwd,
    remoteName,
  );

  // With no origin to compare against, the only remote is the repository change requests
  // are created in unless the host's own configuration names another, so a branch on it is
  // not a fork. With several remotes, or with that other target, it may still be a fork.
  const isOnlyRemote =
    remoteName !== null &&
    remoteName !== "origin" &&
    originRepository.remoteUrlKey === null &&
    (yield* readRemoteNames(cwd)).length === 1 &&
    (yield* targetsRemote(cwd, remoteName, remoteRepository));
  const isForeignRemote = remoteName !== null && remoteName !== "origin" && !isOnlyRemote;

  const isCrossRepository =
    (remoteRepository.repositoryNameWithOwner !== null &&
    originRepository.repositoryNameWithOwner !== null
      ? remoteRepository.repositoryNameWithOwner.toLowerCase() !==
        originRepository.repositoryNameWithOwner.toLowerCase()
      : isForeignRemote && remoteRepository.repositoryNameWithOwner !== null) ||
    // A fork as origin, with the host targeting another remote such as upstream.
    (remoteName !== null &&
      !isOnlyRemote &&
      remoteRepository.repositoryNameWithOwner !== null &&
      !(yield* targetsRemote(cwd, remoteName, remoteRepository)));

  const ownerHeadSelector =
    remoteRepository.ownerLogin && headBranch.length > 0
      ? `${remoteRepository.ownerLogin}:${headBranch}`
      : null;
  const remoteAliasHeadSelector =
    remoteName && headBranch.length > 0 ? `${remoteName}:${headBranch}` : null;
  const shouldProbeRemoteOwnedSelectors = isCrossRepository || isForeignRemote;

  const headSelectors: string[] = [];
  if (isCrossRepository && shouldProbeRemoteOwnedSelectors) {
    appendUnique(headSelectors, ownerHeadSelector);
    appendUnique(
      headSelectors,
      remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
    );
  }
  if (shouldProbeLocalBranchSelector) {
    appendUnique(headSelectors, details.branch);
  }
  appendUnique(headSelectors, headBranch !== details.branch ? headBranch : null);
  if (!isCrossRepository && shouldProbeRemoteOwnedSelectors) {
    appendUnique(headSelectors, ownerHeadSelector);
    appendUnique(
      headSelectors,
      remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
    );
  }

  return {
    localBranch: details.branch,
    headBranch,
    headSelectors,
    preferredHeadSelector: ownerHeadSelector && isCrossRepository ? ownerHeadSelector : headBranch,
    remoteName,
    headRemoteUrlKey:
      remoteRepository.remoteUrlKey ?? (remoteName === null ? originRepository.remoteUrlKey : null),
    targetRemoteUrlKey: originRepository.remoteUrlKey,
    headRepositoryNameWithOwner: remoteRepository.repositoryNameWithOwner,
    headRepositoryOwnerLogin: remoteRepository.ownerLogin,
    isCrossRepository,
  } satisfies BranchHeadContext;
});

// A branch whose upstream is on another forge than the checkout's remotes name (a TanStack
// Source companion in a GitHub checkout) has its pull request on that forge.
export const branchChangeRequestProvider = Effect.fn("branchChangeRequestProvider")(function* (
  readRemoteUrl: ReadRemoteUrl,
  cwd: string,
  remoteName: string | null,
) {
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const provider = yield* providers.resolve({ cwd });
  if (remoteName === null) return provider;
  const remoteUrl = yield* readRemoteUrl(cwd, remoteName);
  const remoteProvider =
    remoteUrl === null ? null : sourceControlDefinitions.recognizeRemote(remoteUrl);
  if (
    remoteUrl === null ||
    remoteProvider === null ||
    remoteProvider.kind === "unknown" ||
    remoteProvider.kind === provider.kind
  )
    return provider;
  return (yield* providers.resolveHandle({
    cwd,
    context: { provider: remoteProvider, remoteName, remoteUrl },
  })).provider;
});

export const findOpenPr = Effect.fn("findOpenPr")(function* (
  readRemoteUrl: ReadRemoteUrl,
  cwd: string,
  headContext: Pick<
    BranchHeadContext,
    | "headBranch"
    | "headSelectors"
    | "headRepositoryNameWithOwner"
    | "headRepositoryOwnerLogin"
    | "isCrossRepository"
    | "remoteName"
  >,
  ownerHeadSelector?: string,
  baseBranch?: string,
) {
  const provider = yield* branchChangeRequestProvider(readRemoteUrl, cwd, headContext.remoteName);
  const probe = headBranchProbe(provider, headContext.headSelectors, "open", ownerHeadSelector);
  for (const headSelector of probe.headSelectors) {
    const pullRequests = yield* provider.listChangeRequests({
      cwd,
      headSelector,
      state: "open",
      // Filtering by base happens after the host's limit, so one result can hide the match.
      limit: baseBranch === undefined ? probe.limit : Math.max(probe.limit, 20),
    });
    const normalizedPullRequests = pullRequests.map(toPullRequestInfo);

    const firstPullRequest = normalizedPullRequests.find(
      (pullRequest) =>
        matchesBranchHeadContext(pullRequest, headContext) &&
        (baseBranch === undefined || pullRequest.baseRefName === baseBranch),
    );
    if (firstPullRequest) {
      return {
        ...firstPullRequest,
        state: "open",
        updatedAt: Option.none(),
      } satisfies PullRequestInfo;
    }
  }

  return null;
});

type PushRemoteRef = { readonly remoteName: string; readonly upstreamRef: string };

export interface ChangeRequestVcsReads {
  /** Current ref/bookmark name; null means "no named line of work". */
  readonly refName: string | null;
  readonly hasUpstream: boolean;
  readonly upstreamRef: string | null;
  /** Commits the upstream lacks; a change request opened from it would leave them out. */
  readonly aheadCount?: number | undefined;
  /**
   * Finds the published PR head when no upstream is recorded, failing when the remote lacks
   * the local commit. Without it, a missing upstream means the work was never pushed.
   */
  readonly verifyPublishedHead?: (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly pushRemoteRef: PushRemoteRef | undefined;
  }) => Effect.Effect<PushRemoteRef, GitManagerError | GitCommandError>;
  readonly readRangeContext: (
    cwd: string,
    baseRef: string,
  ) => Effect.Effect<GitVcsDriver.GitRangeContext, GitCommandError>;
  /** Raw execution against the repository's Git store, for PR-template detection. */
  readonly executeGit: ExecuteGit;
  /** Directory the hosting provider CLI runs in, the main workspace root under jj. */
  readonly providerCwd: string;
  /** Returns `null` only for an unset key; execution failures must propagate. */
  readonly readConfigValue: (
    cwd: string,
    key: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
  /** Returns the host's bare branch name (e.g. origin/main or refs/heads/main → main), or null. */
  readonly resolveRefName: (
    cwd: string,
    refName: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly resolveDefaultRefName: (
    cwd: string,
    remoteName: string,
  ) => Effect.Effect<string | null, GitCommandError>;
  readonly resolveRemoteTrackingCommit: (input: {
    readonly cwd: string;
    readonly refName: string;
    readonly fallbackRemoteName: string;
  }) => Effect.Effect<{ readonly commitSha: string }, GitCommandError>;
}

export const resolvePrBase = Effect.fn("resolvePrBase")(function* (
  reads: ChangeRequestVcsReads,
  cwd: string,
  branch: string,
  upstreamRef: string | null,
  headContext: Pick<BranchHeadContext, "isCrossRepository" | "remoteName">,
) {
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const configuredRef = yield* reads.readConfigValue(cwd, `branch.${branch}.t3-merge-base-ref`);
  if (configuredRef?.startsWith("refs/heads/") || configuredRef?.startsWith("refs/remotes/")) {
    const configuredBranch = yield* reads.resolveRefName(cwd, configuredRef);
    if (configuredBranch) return { baseBranch: configuredBranch, baseRef: configuredRef };
  }

  const configured =
    (yield* reads.readConfigValue(cwd, `branch.${branch}.t3-merge-base`)) ??
    (yield* reads.readConfigValue(cwd, `branch.${branch}.gh-merge-base`));
  if (configured) {
    const localRef = configured.startsWith("refs/") ? configured : `refs/heads/${configured}`;
    const localBranch = yield* reads.resolveRefName(cwd, localRef);
    if (localBranch) {
      const shadowsRemote =
        configured.includes("/") &&
        !configured.startsWith("refs/") &&
        (yield* reads.resolveRefName(cwd, `refs/remotes/${configured}`)) !== null;
      return {
        baseBranch: localBranch,
        baseRef: configured.startsWith("refs/") || shadowsRemote ? localRef : localBranch,
      };
    }
    if (configured.includes("/") && !configured.startsWith("refs/")) {
      const remoteRef = `refs/remotes/${configured}`;
      const remoteBranch = yield* reads.resolveRefName(cwd, remoteRef);
      if (remoteBranch) return { baseBranch: remoteBranch, baseRef: remoteRef };
    }
    const configuredBranch = yield* reads.resolveRefName(cwd, configured);
    if (configuredBranch) return { baseBranch: configuredBranch, baseRef: configuredBranch };
  }

  if (upstreamRef && !headContext.isCrossRepository) {
    const upstreamBranch = extractBranchNameFromRemoteRef(upstreamRef, {
      remoteName: headContext.remoteName,
    });
    if (upstreamBranch.length > 0 && upstreamBranch !== branch) {
      return { baseBranch: upstreamBranch, baseRef: upstreamBranch };
    }
  }

  const defaultFromProvider = yield* providers.resolve({ cwd: reads.providerCwd }).pipe(
    Effect.flatMap((provider) => provider.getDefaultBranch({ cwd: reads.providerCwd })),
    Effect.orElseSucceed(() => null),
  );
  if (defaultFromProvider) {
    return { baseBranch: defaultFromProvider, baseRef: defaultFromProvider };
  }

  const defaultFromRemote = yield* reads.resolvePrimaryRemoteName(cwd).pipe(
    Effect.flatMap((remoteName) => reads.resolveDefaultRefName(cwd, remoteName)),
    Effect.orElseSucceed(() => null),
  );
  if (defaultFromRemote) {
    return { baseBranch: defaultFromRemote, baseRef: defaultFromRemote };
  }

  return { baseBranch: "main", baseRef: "main" };
});

const resolveBaseRangeRef = Effect.fn("resolveBaseRangeRef")(function* (
  reads: ChangeRequestVcsReads,
  cwd: string,
  baseBranch: string,
) {
  if (baseBranch.startsWith("refs/")) return baseBranch;
  const remoteName = yield* reads
    .resolvePrimaryRemoteName(cwd)
    .pipe(Effect.orElseSucceed(() => null));
  if (!remoteName) return baseBranch;

  return yield* reads
    .resolveRemoteTrackingCommit({
      cwd,
      refName: baseBranch,
      fallbackRemoteName: remoteName,
    })
    .pipe(
      Effect.map((resolved) => resolved.commitSha),
      Effect.orElseSucceed(() => baseBranch),
    );
});

/**
 * The commit message (and, for a feature-branch action, the branch name) a stacked action commits
 * with. Only the working-copy context read is VCS-specific, so it is the one thing passed in.
 */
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
    ChangeRequestStepServices
  > {
    const textGeneration = yield* TextGeneration.TextGeneration;
    const customCommit = parseCustomCommitMessage(input.commitMessage ?? "");
    const context = yield* input.prepareCommitContext(input.cwd, input.filePaths, {
      includePatch: customCommit === null,
    });
    if (!context) {
      return null;
    }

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

const readThreadContext = Effect.fnUntraced(
  function* (threadId: ThreadId | undefined) {
    if (threadId === undefined) return NO_THREAD_CONTEXT;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const { thread, runs, visibleTurnItems } = yield* threads.getThreadProjection(threadId);
    const selected = selectHistory({
      messages: visibleTurnItems.flatMap(
        ({ item }) => historicalMessage(limitCommandOutput(item)) ?? [],
      ),
      coverage: "Digest of the thread that made this change, oldest first.",
      budget: PR_THREAD_CONTEXT_BYTES,
    });
    // A thread can switch models mid-way, and a fork inherits its ancestors' history; credit
    // every model behind a turn still visible here. Ancestor runs are best-effort.
    const visibleRunIds = new Set(visibleTurnItems.flatMap(({ item }) => item.runId ?? []));
    const ancestorRuns = yield* Effect.forEach(
      new Set(
        visibleTurnItems.flatMap(({ item }) => (item.threadId === threadId ? [] : item.threadId)),
      ),
      (ancestorId) =>
        threads.getThreadRecords(ancestorId, ["runs"]).pipe(
          Effect.map((records) => records.runs),
          Effect.orElseSucceed(() => []),
        ),
    );
    // Visibility already hides local rollbacks; an ancestor's later rollback leaves the fork's
    // inherited work in place. A queued run shows its message before it starts.
    const runSelections = [...runs, ...ancestorRuns.flat()]
      .filter((run) => visibleRunIds.has(run.id) && run.startedAt !== null)
      .map((run) => run.modelSelection);
    const providers = yield* providerRegistry.getProviders;
    const producedBy = Arr.dedupeWith(
      (runSelections.length > 0 ? runSelections : [thread.modelSelection]).map(
        ({ instanceId, model }) => {
          // The instance's displayName is a user label (often an account), not the harness.
          // Default instances are named after their driver; a removed custom one names nothing.
          const harness =
            PROVIDER_DISPLAY_NAMES[
              providers.find((provider) => provider.instanceId === instanceId)?.driver ??
                ProviderDriverKind.make(instanceId)
            ];
          return harness === undefined ? { model } : { model, harness };
        },
      ),
      (left, right) => left.model === right.model && left.harness === right.harness,
    );
    return {
      producedBy,
      history:
        selected.messages.length === 0
          ? undefined
          : renderHistory(selected.messages, selected.context),
    };
  },
  (effect, threadId) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.logWarning("GitManager.readThreadContext failed", {
          threadId,
          errorTag: error._tag,
        }).pipe(Effect.as(NO_THREAD_CONTEXT)),
      ),
    ),
);

/** Opens a change request for the pushed line of work, or returns the one already open. */
export const openChangeRequestFromBranch = Effect.fn("openChangeRequestFromBranch")(function* <
  E,
  R,
>(input: {
  readonly cwd: string;
  /** Used when `reads.refName` is null. */
  readonly fallbackRefName: string | null;
  readonly tempDir: string;
  readonly emit: GitActionProgressEmitter;
  readonly reads: ChangeRequestVcsReads;
  /** Git resolves this before reading status so provider failures retain precedence. */
  readonly provider?: SourceControlProvider.SourceControlProvider["Service"];
  /** A configured push remote receives the commits, so the PR head is its branch. */
  readonly pushRemoteRef?:
    | { readonly remoteName: string; readonly upstreamRef: string }
    | undefined;
  readonly requestedBase?: string | undefined;
  readonly draft?: boolean;
  /** The branch a caller found checked out here; the worktree may have switched since. */
  readonly expectedBranch?: string | undefined;
  readonly content: (input: {
    readonly provider: SourceControlProvider.SourceControlProvider["Service"];
    readonly baseBranch: string;
    readonly baseRef: string;
    readonly headBranch: string;
  }) => Effect.Effect<{ readonly title: string; readonly body: string }, E, R>;
}) {
  const { cwd, emit, reads } = input;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;

  const provider = input.provider ?? (yield* providers.resolve({ cwd: reads.providerCwd }));
  const terms = sourceControlDefinitions.get(provider.kind).changeRequest;
  if (input.expectedBranch !== undefined && input.expectedBranch !== reads.refName) {
    return yield* new GitManagerError({
      operation: "createPullRequest",
      cwd,
      reason: "head-moved",
      detail: `${input.expectedBranch} is no longer checked out at ${cwd}. No pull request was opened. Try again.`,
    });
  }
  const branch = reads.refName ?? input.fallbackRefName;
  if (!branch) {
    return yield* new GitManagerError({
      operation: "runPrStep",
      cwd,
      reason: "detached-head",
      detail: "Cannot create a pull request from detached HEAD.",
    });
  }
  // A restricted fetch refspec can leave a published branch without a local upstream.
  // In that case Git's ahead count is relative to the base, so verify the actual PR head.
  let headRef = input.pushRemoteRef;
  if (!reads.hasUpstream) {
    if (!reads.verifyPublishedHead) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        reason: "not-pushed",
        detail: "Current branch has not been pushed. Push before creating a PR.",
      });
    }
    headRef = yield* reads.verifyPublishedHead({
      cwd,
      branch,
      pushRemoteRef: input.pushRemoteRef,
    });
  }

  // A separate push remote receives the commits while the branch keeps tracking its upstream.
  const headContext = yield* resolveBranchHeadContext(
    (configCwd, key) =>
      reads.readConfigValue(configCwd, key).pipe(Effect.orElseSucceed(() => null)),
    reads.executeGit,
    cwd,
    headRef ? { branch, ...headRef } : { branch, upstreamRef: reads.upstreamRef },
  );

  // A head can have open PRs into several bases; only one into the requested base is this PR.
  const existing = yield* findOpenPr(
    remoteUrlReader(reads.executeGit),
    reads.providerCwd,
    headContext,
    undefined,
    input.requestedBase,
  );
  if (existing) {
    return {
      status: "opened_existing" as const,
      url: existing.url,
      number: existing.number,
      baseBranch: existing.baseRefName,
      headBranch: existing.headRefName,
      title: existing.title,
    };
  }

  // A PR opened from the remote branch would leave out commits not pushed yet. The ahead
  // count is against the upstream, which a push to a separate push remote leaves behind.
  const aheadCount = reads.aheadCount ?? 0;
  if (reads.hasUpstream && !input.pushRemoteRef && aheadCount > 0) {
    return yield* new GitManagerError({
      operation: "runPrStep",
      cwd,
      reason: "unpushed-commits",
      detail: `The branch has ${aheadCount} unpushed commit${aheadCount === 1 ? "" : "s"}. Push before opening the PR.`,
    });
  }
  const resolved = yield* resolvePrBase(reads, cwd, branch, reads.upstreamRef, headContext);
  const baseBranch = input.requestedBase ?? resolved.baseBranch;
  const generated = yield* input.content({
    provider,
    baseBranch,
    baseRef: input.requestedBase ?? resolved.baseRef,
    headBranch: headContext.headBranch,
  });

  const uuid = yield* random.uuidV4().pipe(
    Effect.mapError(
      (cause) =>
        new GitManagerError({
          operation: "randomUUIDv4",
          cwd,
          detail: "Failed to generate Git operation identifier.",
          cause,
        }),
    ),
  );
  const bodyFile = path.join(input.tempDir, `t3code-pr-body-${process.pid}-${uuid}.md`);
  yield* fileSystem.writeFileString(bodyFile, generated.body).pipe(
    Effect.mapError(
      (cause) =>
        new GitManagerError({
          operation: "runPrStep",
          cwd,
          reason: "body-not-written",
          detail: "Failed to write pull request body temp file.",
          cause,
        }),
    ),
  );
  yield* emit({
    kind: "phase_started",
    phase: "pr",
    label: `Creating ${terms.singular}...`,
  });
  yield* provider
    .createChangeRequest({
      cwd: reads.providerCwd,
      baseRefName: baseBranch,
      headSelector: headContext.preferredHeadSelector,
      ...(provider.kind === "gitlab" &&
      headContext.isCrossRepository &&
      headContext.headRepositoryNameWithOwner
        ? {
            source: {
              repository: headContext.headRepositoryNameWithOwner,
              refName: headContext.headBranch,
            },
          }
        : {}),
      title: generated.title,
      bodyFile,
      ...(input.draft ? { draft: true } : {}),
    })
    .pipe(Effect.ensuring(fileSystem.remove(bodyFile).pipe(Effect.ignore)));

  // The PR already exists at this point, so a failed lookup only loses its metadata.
  const created = yield* findOpenPr(
    remoteUrlReader(reads.executeGit),
    reads.providerCwd,
    headContext,
    undefined,
    baseBranch,
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("GitManager.runPrStep lookup after create failed", {
        provider: provider.kind,
        errorTag: error._tag,
      }).pipe(Effect.as(null)),
    ),
  );
  if (!created) {
    return {
      status: "created" as const,
      baseBranch,
      headBranch: headContext.headBranch,
      title: generated.title,
    };
  }

  return {
    status: "created" as const,
    url: created.url,
    number: created.number,
    baseBranch: created.baseRefName,
    headBranch: created.headRefName,
    title: created.title,
  };
});

export const runChangeRequestStep = (input: {
  readonly settings: SourceControlTextGenerationSettings;
  readonly cwd: string;
  readonly fallbackRefName: string | null;
  readonly threadId?: ThreadId | undefined;
  readonly tempDir: string;
  readonly emit: GitActionProgressEmitter;
  readonly reads: ChangeRequestVcsReads;
  readonly provider?: SourceControlProvider.SourceControlProvider["Service"];
  readonly pushRemoteRef?:
    | { readonly remoteName: string; readonly upstreamRef: string }
    | undefined;
  /** The branch a caller found checked out here; the worktree may have switched since. */
  readonly expectedBranch?: string | undefined;
}) => {
  const { cwd, emit, reads, settings } = input;
  return openChangeRequestFromBranch({
    ...input,
    content: Effect.fn("runChangeRequestStep.content")(function* ({
      provider,
      baseBranch,
      baseRef,
      headBranch,
    }) {
      const textGeneration = yield* TextGeneration.TextGeneration;
      const terms = sourceControlDefinitions.get(provider.kind).changeRequest;
      yield* emit({
        kind: "phase_started",
        phase: "pr",
        label: `Generating ${terms.shortLabel} content...`,
      });
      const baseRangeRef = yield* resolveBaseRangeRef(reads, cwd, baseRef);
      const rangeContext = yield* reads.readRangeContext(cwd, baseRangeRef);
      const policy = yield* resolveStylePolicy(reads.executeGit, cwd, settings);
      const changeRequestTemplate =
        settings.style.followChangeRequestTemplates && provider.readChangeRequestTemplate
          ? Option.getOrUndefined(
              yield* provider.readChangeRequestTemplate({
                cwd: reads.providerCwd,
                treeish: baseRangeRef,
              }),
            )
          : undefined;
      const { history: threadContext, producedBy } = yield* readThreadContext(input.threadId);

      return yield* textGeneration.generatePrContent({
        cwd,
        baseBranch,
        headBranch,
        commitSummary: limitContext(rangeContext.commitSummary, 20_000),
        diffSummary: limitContext(rangeContext.diffSummary, 20_000),
        diffPatch: limitContext(rangeContext.diffPatch, 60_000),
        ...(changeRequestTemplate ? { changeRequestTemplate } : {}),
        ...(threadContext ? { threadContext } : {}),
        producedBy,
        ...(policy ? { policy } : {}),
        modelSelection: settings.modelSelection,
        projectId: settings.projectId,
      });
    }),
  });
};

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
  // Source-control helpers also run without orchestration in the CLI and focused tests.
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

/**
 * Environment settings with the acting project's overrides applied, resolved to the writer model
 * and style both the commit and the change-request phases generate with.
 */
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
