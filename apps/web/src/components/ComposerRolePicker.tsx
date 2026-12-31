import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectAgentRole } from "@t3tools/contracts/project";
import { UserRoundIcon } from "lucide-react";
import { use } from "react";
import { T, useGT, Var } from "gt-react";

import { projectEnvironment } from "../state/projects";
import { useEnvironmentQuery } from "../state/query";
import { HiddenThreadContext } from "./chat/backgroundThread";
import { ComposerControl } from "./chat/ComposerControl";
import { useComposerMenuProps } from "./chat/composerEventScope";
import { useComposerMenuState } from "./chat/useComposerMenuState";
import { ComposerContextLabel } from "./ComposerContextLabel";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";
import { PickerRowContent } from "./ui/picker-row-content";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

const NO_ROLE = "";

/** Picks the `.agents/roles` role a new thread starts in. Hidden while the project has none. */
export function ComposerRolePicker(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  role: string | undefined;
  /** Skill names the draft's provider has here; undefined while unknown. */
  knownSkills: ReadonlyArray<string> | undefined;
  onRoleChange: (role: ProjectAgentRole | null) => void;
}) {
  const gt = useGT();
  const composerMenuProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(use(HiddenThreadContext));
  const catalog = useEnvironmentQuery(
    projectEnvironment.listAgentRoles({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  ).data;
  const roles = catalog?.roles ?? [];
  const problems = catalog?.problems ?? [];
  if (roles.length === 0 && problems.length === 0) return null;
  const selected = roles.find((role) => role.name === props.role);
  const label = selected === undefined ? gt`No role` : `@${selected.name}`;
  const missingSkills = (role: ProjectAgentRole) =>
    props.knownSkills === undefined || props.knownSkills.length === 0
      ? []
      : (role.skills ?? []).filter(
          (skill) =>
            !props.knownSkills!.some((known) => known.toLowerCase() === skill.toLowerCase()),
        );
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                size="xs"
                className="min-w-0 shrink-0"
                aria-label={gt`Role: ${{ label }}`}
                data-composer-context-control
              />
            }
          />
        }
        label={<T>Role</T>}
      >
        <UserRoundIcon aria-hidden="true" className="size-3" />
        <ComposerContextLabel>{label}</ComposerContextLabel>
      </SharedTooltipTrigger>
      <MenuPopup side="top" align="end" className="max-w-80" {...composerMenuProps}>
        <MenuRadioGroup
          value={selected?.name ?? NO_ROLE}
          onValueChange={(next) => {
            if (typeof next !== "string") return;
            props.onRoleChange(roles.find((role) => role.name === next) ?? null);
          }}
        >
          <MenuRadioItem value={NO_ROLE} closeOnClick>
            <span className="flex min-w-0 items-center gap-2">
              <PickerRowContent title={<T>No role</T>} />
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
          {roles.map((role) => {
            const missing = missingSkills(role);
            return (
              <MenuRadioItem key={role.name} value={role.name} closeOnClick>
                <span className="flex min-w-0 items-center gap-2">
                  <PickerRowContent
                    title={
                      <span className="truncate">
                        @{role.name}
                        {role.title === role.name ? null : (
                          <span className="text-muted-foreground"> · {role.title}</span>
                        )}
                      </span>
                    }
                    description={
                      role.description || missing.length > 0 ? (
                        <>
                          {role.description ? (
                            <span className="line-clamp-2 text-muted-foreground text-xs">
                              {role.description}
                            </span>
                          ) : null}
                          {missing.length > 0 ? (
                            <span className="text-warning-foreground text-xs">
                              <T>
                                Lists skills not found here: <Var>{missing.join(", ")}</Var>
                              </T>
                            </span>
                          ) : null}
                        </>
                      ) : undefined
                    }
                  />
                  <MenuRadioItemIndicator />
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
        {problems.length > 0 ? (
          <>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>
                <T>Roles that can't be used</T>
              </MenuGroupLabel>
              {problems.map((problem) => (
                <MenuItem key={problem.file} disabled>
                  <PickerRowContent
                    title={<span className="truncate">{problem.file}</span>}
                    description={
                      <span className="text-muted-foreground text-xs">{problem.message}</span>
                    }
                  />
                </MenuItem>
              ))}
            </MenuGroup>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
