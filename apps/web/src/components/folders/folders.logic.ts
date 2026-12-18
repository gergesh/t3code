import { selectPairingEndpoint } from "@t3tools/client-runtime/environment-access";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";

import { isLoopbackHostname } from "~/environments/primary/target";

/** The host may be Windows, so the separator is the one its paths already use. */
function hostPathSeparator(path: string): "/" | "\\" {
  return path.includes("\\") && !path.includes("/") ? "\\" : "/";
}

export function joinHostPath(directory: string, name: string): string {
  const separator = hostPathSeparator(directory);
  return directory.endsWith(separator) ? `${directory}${name}` : `${directory}${separator}${name}`;
}

export function hostPathSegments(path: string): ReadonlyArray<{ name: string; path: string }> {
  const separator = hostPathSeparator(path);
  const parts = path.split(separator).filter((part) => part !== "");
  const crumbs: Array<{ name: string; path: string }> = [];
  let accumulated = separator === "/" ? "" : (parts.shift() ?? "");
  if (separator === "/") crumbs.push({ name: "/", path: "/" });
  else if (accumulated !== "") crumbs.push({ name: accumulated, path: `${accumulated}\\` });
  for (const part of parts) {
    accumulated = `${accumulated}${separator}${part}`;
    crumbs.push({ name: part, path: accumulated });
  }
  return crumbs;
}

export interface ShareOrigin {
  readonly id: string;
  readonly label: string;
  readonly baseUrl: string;
  /** Only this machine can open it. */
  readonly loopback: boolean;
}

/**
 * The addresses a link can be built on: what the host advertises (Tailscale, LAN, T3 Connect),
 * then the address this client reached it on. Which is reachable for the reader is the owner's
 * call, so the dialog lets them pick.
 */
export function shareOrigins(input: {
  readonly endpoints: ReadonlyArray<AdvertisedEndpoint>;
  readonly currentBaseUrl: string | null;
  readonly defaultEndpointKey: string | null;
  readonly currentLabel: string;
}): { readonly origins: ReadonlyArray<ShareOrigin>; readonly defaultId: string | null } {
  const origins: Array<ShareOrigin> = [];
  const seen = new Set<string>();
  const add = (origin: ShareOrigin) => {
    const key = origin.baseUrl.replace(/\/+$/u, "");
    if (seen.has(key)) return;
    seen.add(key);
    origins.push(origin);
  };
  for (const endpoint of input.endpoints) {
    if (endpoint.status === "unavailable") continue;
    add({
      id: endpoint.id,
      label: endpoint.label,
      baseUrl: endpoint.httpBaseUrl,
      loopback: endpoint.reachability === "loopback",
    });
  }
  if (input.currentBaseUrl !== null) {
    add({
      id: "current",
      label: input.currentLabel,
      baseUrl: input.currentBaseUrl,
      loopback: isLoopbackBaseUrl(input.currentBaseUrl),
    });
  }
  const preferred = selectPairingEndpoint(input.endpoints, input.defaultEndpointKey);
  const preferredOrigin = origins.find((origin) => origin.id === preferred?.id);
  const reachable = origins.find((origin) => !origin.loopback);
  return {
    origins,
    defaultId: (preferredOrigin ?? reachable ?? origins[0])?.id ?? null,
  };
}

function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const { hostname, protocol } = new URL(baseUrl);
    return (
      (protocol !== "http:" && protocol !== "https:") ||
      isLoopbackHostname(hostname) ||
      hostname.endsWith(".localhost")
    );
  } catch {
    return true;
  }
}

export function folderShareUrl(baseUrl: string, urlPath: string): string {
  return new URL(urlPath, baseUrl).toString();
}

export const EXPIRY_OPTIONS = [
  { id: "never", ms: null },
  { id: "1h", ms: 60 * 60 * 1000 },
  { id: "1d", ms: 24 * 60 * 60 * 1000 },
  { id: "7d", ms: 7 * 24 * 60 * 60 * 1000 },
  { id: "30d", ms: 30 * 24 * 60 * 60 * 1000 },
] as const;
export type ExpiryOptionId = (typeof EXPIRY_OPTIONS)[number]["id"];

export function expiryMs(id: ExpiryOptionId): number | null {
  return EXPIRY_OPTIONS.find((option) => option.id === id)?.ms ?? null;
}

export const FOLDERS_ROUTE = "/folders";
