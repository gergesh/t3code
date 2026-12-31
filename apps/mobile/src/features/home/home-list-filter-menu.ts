import { type EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import type { ReactNode } from "react";

import { mSource, msg } from "gt-react-native";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import type { AppBarMenu } from "../../components/ui/AppBar.types";
import type { MessageResolver } from "../../i18n/messages";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";

export interface HomeListFilterMenuEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly icon: (typeof ENVIRONMENT_MACHINE_SYMBOLS)[EnvironmentMachineKind];
}

export function homeListFilterEnvironments(
  environments: ReadonlyArray<WorkspaceEnvironment>,
  machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>,
) {
  return orderPinnedEnvironmentsFirst(
    Arr.sort(
      environments
        .filter((environment) => environment.isEnabled)
        .map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.environmentLabel,
          icon: ENVIRONMENT_MACHINE_SYMBOLS[
            machineByEnvironmentId.get(environment.environmentId) ?? "server"
          ],
          connectionState: environment.connectionState,
          isPinned: environment.isPinned,
        })),
      Order.mapInput(Order.String, (environment: { readonly label: string }) => environment.label),
    ),
    (environment) => environment.isPinned,
  );
}

export interface HomeListFilterMenuProject {
  readonly key: string;
  readonly label: string;
  readonly representative: EnvironmentProject;
}

/** One bar button per filter, each opening its own picker; "All …" clears it. */
export function buildHomeListFilterMenus(
  props: {
    readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
    readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
    readonly selectedEnvironmentId: EnvironmentId | null;
    readonly selectedProjectKey: string | null;
    readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
    readonly onProjectChange: (projectKey: string | null) => void;
    readonly onSelectThreads?: () => void;
    /** `null` is "All projects". */
    readonly renderProjectIcon: (project: EnvironmentProject | null, size: number) => ReactNode;
  },
  resolve: MessageResolver = mSource,
): AppBarMenu[] {
  const selectedEnvironment = props.environments.find(
    (environment) => environment.environmentId === props.selectedEnvironmentId,
  );
  const selectedProject = props.projects.find(
    (project) => project.key === props.selectedProjectKey,
  );
  return [
    {
      title: selectedEnvironment
        ? resolve(msg`Filter threads by environment: ${{ environment: selectedEnvironment.label }}`)
        : resolve(msg("Filter threads by environment")),
      icon: "server.rack",
      selected: selectedEnvironment !== undefined,
      items: [
        {
          id: "all-environments",
          title: resolve(msg("All environments")),
          selected: props.selectedEnvironmentId === null,
          onPress: () => props.onEnvironmentChange(null),
        },
        ...props.environments.map((environment) => ({
          id: `environment:${environment.environmentId}`,
          title: environment.label,
          icon: environment.icon,
          selected: props.selectedEnvironmentId === environment.environmentId,
          onPress: () => props.onEnvironmentChange(environment.environmentId),
        })),
      ],
    },
    {
      title: selectedProject
        ? resolve(msg`Filter threads by project: ${{ project: selectedProject.label }}`)
        : resolve(msg("Filter threads by project")),
      icon: selectedProject ? "folder.fill" : "folder",
      selected: selectedProject !== undefined,
      items: [
        {
          id: "project:all",
          title: resolve(msg("All projects")),
          selected: props.selectedProjectKey === null,
          renderIcon: (size) => props.renderProjectIcon(null, size),
          onPress: () => props.onProjectChange(null),
        },
        ...props.projects.map((project) => ({
          id: `project:${project.key}`,
          title: project.label,
          selected: props.selectedProjectKey === project.key,
          renderIcon: (size: number) => props.renderProjectIcon(project.representative, size),
          onPress: () => props.onProjectChange(project.key),
        })),
        ...(props.onSelectThreads
          ? [
              {
                id: "select-threads",
                title: resolve(msg("Select threads")),
                icon: "checkmark.circle",
                onPress: props.onSelectThreads,
              },
            ]
          : []),
      ],
    },
  ];
}
