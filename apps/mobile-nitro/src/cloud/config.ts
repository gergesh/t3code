// Production T3 Connect public configuration, the same values the store builds embed.
// `bundler/connectConfig.ts` replaces the names with a self-hosted relay's values from `.env`.
export const CLERK_PUBLISHABLE_KEY =
  process.env.T3CODE_CLERK_PUBLISHABLE_KEY ?? "pk_live_Y2xlcmsudDMuY29kZXMk";
export const CLERK_RELAY_JWT_TEMPLATE = process.env.T3CODE_CLERK_JWT_TEMPLATE ?? "t3-relay";
export const RELAY_URL = process.env.T3CODE_RELAY_URL ?? "https://relay.t3.codes";
