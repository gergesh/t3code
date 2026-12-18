import { describe, expect, it } from "vite-plus/test";

import { folderShareUrl, hostPathSegments, joinHostPath, shareOrigins } from "./folders.logic";

describe("host paths", () => {
  it("joins and splits with the host's own separator", () => {
    expect(joinHostPath("/home/a", "b.txt")).toBe("/home/a/b.txt");
    expect(joinHostPath("/", "etc")).toBe("/etc");
    expect(joinHostPath("C:\\Users\\a", "b.txt")).toBe("C:\\Users\\a\\b.txt");
    expect(hostPathSegments("/home/a")).toEqual([
      { name: "/", path: "/" },
      { name: "home", path: "/home" },
      { name: "a", path: "/home/a" },
    ]);
    expect(hostPathSegments("C:\\Users\\a")).toEqual([
      { name: "C:", path: "C:\\" },
      { name: "Users", path: "C:\\Users" },
      { name: "a", path: "C:\\Users\\a" },
    ]);
  });
});

describe("share origins", () => {
  const input = { endpoints: [], defaultEndpointKey: null, currentLabel: "Current" };

  it("prefers an address a guest could reach over this machine's own", () => {
    const loopback = shareOrigins({ ...input, currentBaseUrl: "http://127.0.0.1:3773/" });
    expect(loopback.origins).toEqual([
      { id: "current", label: "Current", baseUrl: "http://127.0.0.1:3773/", loopback: true },
    ]);
    const remote = shareOrigins({ ...input, currentBaseUrl: "https://host.tail1234.ts.net/" });
    expect(remote.defaultId).toBe("current");
    expect(remote.origins[0]?.loopback).toBe(false);
  });

  it("builds the link on the chosen address", () => {
    expect(folderShareUrl("https://host.example/", "/api/share/abc/")).toBe(
      "https://host.example/api/share/abc/",
    );
  });
});
