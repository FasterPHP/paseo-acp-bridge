// Local or remote targets, and choosing a workspace by name or host path (src/workspaces.ts).
import { describe, expect, test } from "bun:test";
import type { Target } from "../src/target.ts";
import { isRemoteTarget, localEndpoint, matchWorkspace, TEST_REMOTE_ENV, unknownWorkspaceMessage, workspaceAt, workspaceEntry, workspaceRequiredMessage } from "../src/workspaces.ts";

const host = (value: string): Target => ({ kind: "host", host: value, description: value, source: "option" });
const home: Target = { kind: "home", home: "/tmp/scratch", isDefault: false, source: "option" };

describe("Local and remote targets", () => {
  test("Local by default: a home target is local", () => {
    expect(isRemoteTarget(home, {})).toBe(false);
  });

  test("Loopback host: 127.0.0.1, the rest of 127/8, localhost, ::1, a Unix socket and a bare port are local", () => {
    for (const value of ["127.0.0.1:16701", "tcp://127.0.0.1:16701", "127.0.1.1:6767", "localhost:16701", "[::1]:16701", "unix:///tmp/paseo.sock", "/tmp/paseo.sock", "16701"]) {
      expect({ value, remote: isRemoteTarget(host(value), {}) }).toEqual({ value, remote: false });
    }
  });

  test("Remote without a workspace: another machine's address, a name and SSH are remote", () => {
    for (const value of ["192.168.1.20:6767", "tcp://10.0.0.5:6767", "paseo.example.com:6767", "ssh://me@build-box"]) {
      expect({ value, remote: isRemoteTarget(host(value), {}) }).toEqual({ value, remote: true });
    }
  });

  test("the test hook makes any target remote", () => {
    expect(isRemoteTarget(home, { [TEST_REMOTE_ENV]: "1" })).toBe(true);
    expect(isRemoteTarget(host("127.0.0.1:16701"), { [TEST_REMOTE_ENV]: "1" })).toBe(true);
  });

  test("endpoints as written", () => {
    expect(localEndpoint("pipe://paseo")).toBe(true);
    expect(localEndpoint("wss://relay.example.com")).toBe(false);
    expect(localEndpoint("host.docker.internal:6767")).toBe(false);
  });
});

describe("choosing a workspace", () => {
  const app = workspaceEntry({ id: "wks_app", name: "app", title: null, workspaceDirectory: "/srv/app", projectRootPath: "/srv/app" });
  const lib = workspaceEntry({ id: "wks_lib", name: "lib", title: "Library", projectRootPath: "/srv/lib" });
  const named = workspaceEntry({ id: "wks_odd", name: "/srv/app", title: null, workspaceDirectory: "/srv/other", projectRootPath: "/srv/other" });

  test("the entry: ID, name, title when set, and the host path (workspaceDirectory, else projectRootPath)", () => {
    expect(app).toEqual({ id: "wks_app", name: "app", path: "/srv/app" });
    expect(lib).toEqual({ id: "wks_lib", name: "lib", title: "Library", path: "/srv/lib" });
  });

  test("By name: by name first, then by host path", () => {
    expect(matchWorkspace([app, lib], "lib")?.id).toBe("wks_lib");
    expect(matchWorkspace([app, lib], "/srv/lib/")?.id).toBe("wks_lib");
    expect(matchWorkspace([app, named], "/srv/app")?.id).toBe("wks_odd");
    expect(matchWorkspace([app, lib], "nope")).toBeUndefined();
    expect(workspaceAt([app, lib], "/srv/app")?.id).toBe("wks_app");
  });

  test("Unknown: the message names the value and lists the workspaces", () => {
    expect(unknownWorkspaceMessage("10.0.0.5:6767", "nope", [app, lib])).toBe("Paseo at 10.0.0.5:6767 has no workspace named nope or at that path; its workspaces: app (/srv/app), lib (/srv/lib)");
    expect(workspaceRequiredMessage("10.0.0.5:6767")).toBe(
      "Paseo at 10.0.0.5:6767 is on another machine; choose a workspace for this session (the Workspace option, or `--workspace <name>` in the bridge's arguments)",
    );
  });
});
