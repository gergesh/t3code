import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { T } from "gt-react";

import { FolderBrowser } from "../components/folders/FolderBrowser";
import { FOLDERS_ROUTE } from "../components/folders/folders.logic";
import { usePrimaryEnvironmentId } from "../state/environments";

function FoldersRoute() {
  const { path } = Route.useSearch();
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  if (environmentId === null) {
    return (
      <p className="p-6 text-sm text-muted-foreground">
        <T>Connect to an environment to browse its folders.</T>
      </p>
    );
  }
  return (
    <FolderBrowser
      environmentId={environmentId}
      path={path}
      onNavigate={(next) => void navigate({ to: FOLDERS_ROUTE, search: { path: next } })}
    />
  );
}

export const Route = createFileRoute("/_chat/folders")({
  validateSearch: (search: Record<string, unknown>): { path?: string } =>
    typeof search.path === "string" && search.path !== "" ? { path: search.path } : {},
  component: FoldersRoute,
});
