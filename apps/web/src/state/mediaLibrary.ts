import { createMediaLibraryEnvironmentAtoms } from "@t3tools/client-runtime/state/media-library";

import { connectionAtomRuntime } from "../connection/runtime";

export const mediaLibraryEnvironment = createMediaLibraryEnvironmentAtoms(connectionAtomRuntime);
