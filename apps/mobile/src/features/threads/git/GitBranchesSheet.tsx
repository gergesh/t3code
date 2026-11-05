import { sanitizeFeatureBranchName } from "@t3tools/shared/git";
import {
  resolveVcsTerminology,
  resolveVcsUnsupportedReason,
  supportsVcsActions,
} from "@t3tools/shared/vcs";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../../../components/ui/AppText";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { FitSheet } from "../../../components/ui/FitSheet";
import { FormField, FormSection } from "../../../components/ui/FormSection";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListSection } from "../../../components/ui/ListSection";
import { useEnvironmentQuery } from "../../../state/query";
import { usePaginatedBranches } from "../../../state/queries";
import { useThreadSelection } from "../../../state/use-thread-selection";
import { useSelectedThreadGitActions } from "../../../state/use-selected-thread-git-actions";
import { useSelectedThreadGitState } from "../../../state/use-selected-thread-git-state";
import { useSelectedThreadWorktree } from "../../../state/use-selected-thread-worktree";
import { vcsEnvironment } from "../../../state/vcs";
import { useRefreshBranchesOnFocus } from "../use-refresh-branches-on-focus";
import { SheetActionButton } from "./gitSheetComponents";

type GitBranchesSheetProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
}>;

export function GitBranchesSheet(_props: GitBranchesSheetProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const { selectedThread } = useThreadSelection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  useRefreshBranchesOnFocus(selectedThread?.environmentId, selectedThreadCwd);
  const gitState = useSelectedThreadGitState();
  const gitActions = useSelectedThreadGitActions();
  const canChangeThreadBranch = gitActions.canChangeThreadBranch;

  const gitStatus = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd, includeRemote: false },
        })
      : null,
  );

  const vcsTerminology = resolveVcsTerminology(gitStatus.data);
  const vcsUnsupportedReason = resolveVcsUnsupportedReason(gitStatus.data);
  const vcsActionsSupported = supportsVcsActions(gitStatus.data);
  const currentBranch = gitStatus.data?.refName ?? selectedThread?.branch ?? null;
  const currentWorktreePath = selectedThreadCwd;
  const branchPages = usePaginatedBranches({
    environmentId: selectedThread?.environmentId ?? null,
    cwd: selectedThreadCwd,
    query: null,
    refKind: "local",
  });
  // The saved first page shows until the live pages answer, including offline.
  // Servers older than refKind return remote refs too.
  const availableBranches =
    branchPages.data === null
      ? gitState.selectedThreadBranches
      : branchPages.refs.filter((branch) => !branch.isRemote);
  // Live ref pages stay waiting for changes, so only an unanswered first page is loading.
  const branchesLoading =
    branchPages.data === null && branchPages.isPending && availableBranches.length === 0;
  const busy = gitState.gitOperationLabel !== null;

  const [newBranchName, setNewBranchName] = useState("");
  const [worktreeBaseBranchOverride, setWorktreeBaseBranchOverride] = useState<string | null>(null);
  const worktreeBaseBranch =
    worktreeBaseBranchOverride ?? (currentBranch === null ? "main" : currentBranch);
  const [worktreeBranchName, setWorktreeBranchName] = useState("");

  const isThisCheckout = (branch: (typeof availableBranches)[number]) =>
    branch.current || branch.worktreePath === currentWorktreePath;
  const disabledExistingBranchNames: Array<string> = [];
  for (const branch of availableBranches) {
    if (branch.worktreePath !== null && !isThisCheckout(branch)) {
      disabledExistingBranchNames.push(branch.name);
    }
  }
  const disabledExistingBranches = new Set(disabledExistingBranchNames);

  return (
    <FitSheet
      header={
        <SheetHeader
          title={gt("{refNounPluralTitle} & {workspaceNounPlural}", {
            refNounPluralTitle: vcsTerminology.refNounPluralTitle,
            workspaceNounPlural: vcsTerminology.workspaceNounPlural,
          })}
          onClose={() => navigation.goBack()}
        />
      }
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    >
      {vcsUnsupportedReason ? (
        <Text accessibilityRole="alert" className="text-warning-foreground">
          {vcsUnsupportedReason}
        </Text>
      ) : null}
      <FormSection title={gt("New {refNoun}", { refNoun: vcsTerminology.refNoun })}>
        <FormField
          value={newBranchName}
          onChangeText={setNewBranchName}
          placeholder="feature/mobile-polish"
          accessibilityLabel={gt("New {refNoun} name", { refNoun: vcsTerminology.refNoun })}
        />
        <SheetActionButton
          icon="plus"
          label={vcsTerminology.createAndSwitchLabel}
          tone="primary"
          disabled={
            !vcsActionsSupported ||
            !canChangeThreadBranch ||
            busy ||
            newBranchName.trim().length === 0
          }
          onPress={() => {
            if (!vcsActionsSupported) return;
            const branch = sanitizeFeatureBranchName(newBranchName.trim());
            if (branch.length === 0) return;
            void gitActions.onCreateSelectedThreadBranch(branch).then((result) => {
              if (result === null || !navigation.isFocused()) return;
              setNewBranchName("");
              navigation.goBack();
            });
          }}
        />
      </FormSection>

      <FormSection title={gt("New {workspaceNoun}", { workspaceNoun: vcsTerminology.workspaceNoun })}>
        <FormField
          label={gt("Base {refNoun}", { refNoun: vcsTerminology.refNoun })}
          value={worktreeBaseBranch}
          onChangeText={setWorktreeBaseBranchOverride}
          placeholder="main"
          accessibilityLabel={gt("{workspaceNounTitle} base {refNoun}", {
            workspaceNounTitle: vcsTerminology.workspaceNounTitle,
            refNoun: vcsTerminology.refNoun,
          })}
        />
        <FormField
          label={gt("New {refNoun}", { refNoun: vcsTerminology.refNoun })}
          value={worktreeBranchName}
          onChangeText={setWorktreeBranchName}
          placeholder="feature/mobile-thread"
          accessibilityLabel={gt("{workspaceNounTitle} {refNoun} name", {
            workspaceNounTitle: vcsTerminology.workspaceNounTitle,
            refNoun: vcsTerminology.refNoun,
          })}
        />
        <SheetActionButton
          icon="square.split.2x1"
          label={gt("Create {workspaceNoun}", { workspaceNoun: vcsTerminology.workspaceNoun })}
          tone="primary"
          disabled={
            !vcsActionsSupported ||
            !canChangeThreadBranch ||
            busy ||
            worktreeBaseBranch.trim().length === 0 ||
            worktreeBranchName.trim().length === 0
          }
          onPress={() => {
            if (!vcsActionsSupported) return;
            const baseBranch = worktreeBaseBranch.trim();
            const newBranch = worktreeBranchName.trim();
            if (baseBranch.length === 0 || newBranch.length === 0) return;
            void gitActions
              .onCreateSelectedThreadWorktree({ baseBranch, newBranch })
              .then((result) => {
                if (result === null || !navigation.isFocused()) return;
                setWorktreeBranchName("");
                navigation.goBack();
              });
          }}
        />
      </FormSection>

      <ListSection
        title={gt("Existing {refNounPlural}", { refNounPlural: vcsTerminology.refNounPlural })}
        footer={
          branchesLoading
            ? gt("Loading {refNounPlural}...", { refNounPlural: vcsTerminology.refNounPlural })
            : availableBranches.length === 0
              ? gt("No local {refNounPlural} found.", {
                  refNounPlural: vcsTerminology.refNounPlural,
                })
              : undefined
        }
      >
        {availableBranches.map((branch, index) => {
          const disabled = disabledExistingBranches.has(branch.name);
          const subtitle = branch.worktreePath
            ? isThisCheckout(branch)
              ? gt("Checked out in this thread")
              : gt("Checked out in another {workspaceNoun}", {
                  workspaceNoun: vcsTerminology.workspaceNoun,
                })
            : branch.isDefault
              ? vcsTerminology.defaultRefLabel
              : gt("Local {refNoun}", { refNoun: vcsTerminology.refNoun });

          return (
            <ListChoiceRow
              key={branch.name}
              label={branch.name}
              description={subtitle}
              selected={branch.current}
              separated={index > 0}
              disabled={!vcsActionsSupported || !canChangeThreadBranch || busy || disabled}
              onPress={() => {
                if (!vcsActionsSupported) return;
                void gitActions.onCheckoutSelectedThreadBranch(branch.name).then((result) => {
                  if (result === null || !navigation.isFocused()) return;
                  navigation.goBack();
                });
              }}
            />
          );
        })}
      </ListSection>
      {branchPages.data?.nextCursor != null ? (
        <SheetActionButton
          icon="arrow.down.circle"
          label={gt("Load more")}
          disabled={branchPages.isFetchingNextPage}
          onPress={branchPages.loadNext}
        />
      ) : null}
    </FitSheet>
  );
}
