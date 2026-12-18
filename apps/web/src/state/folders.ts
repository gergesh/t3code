import { createFolderEnvironmentAtoms } from "@t3tools/client-runtime/state/folders";

import { connectionAtomRuntime } from "../connection/runtime";

export const folderEnvironment = createFolderEnvironmentAtoms(connectionAtomRuntime);
