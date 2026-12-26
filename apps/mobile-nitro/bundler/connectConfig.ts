import { loadRepoEnv } from "../../../scripts/lib/public-config.ts";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

const NAMES = ["T3CODE_CLERK_PUBLISHABLE_KEY", "T3CODE_CLERK_JWT_TEMPLATE", "T3CODE_RELAY_URL"];

/** Embeds the root `.env`'s T3 Connect values, as apps/mobile does; `src/cloud/config.ts` has the defaults. */
export default function connectConfig() {
  return {
    name: "t3-connect-config",
    options(options: BuildOptions) {
      const env = loadRepoEnv();
      return {
        ...options,
        transform: {
          ...options.transform,
          define: {
            ...options.transform?.define,
            // Hermes has no `process`, so an unset name must be replaced too.
            ...Object.fromEntries(
              NAMES.map((name) => [
                `process.env.${name}`,
                JSON.stringify(env[name]) ?? "undefined",
              ]),
            ),
          },
        },
      };
    },
  };
}
