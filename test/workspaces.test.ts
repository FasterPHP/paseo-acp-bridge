// Local or remote targets, and choosing a workspace by name or host path (src/workspaces.ts).
import { describe, expect, test } from "bun:test";
import type { Target } from "../src/target.ts";
import { isRemoteTarget, localEndpoint, matchWorkspace, planWorkspaces, TEST_REMOTE_ENV, unknownWorkspaceMessage, workspaceAt, workspaceEntry, workspaceOptionOf, workspaceRequiredMessage, type PlanInput } from "../src/workspaces.ts";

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
    expect(app).toMatchObject({ id: "wks_app", name: "app", path: "/srv/app" });
    expect(lib).toMatchObject({ id: "wks_lib", name: "lib", title: "Library", path: "/srv/lib" });
    expect(app).not.toHaveProperty("title");
  });

  test("the entry carries kind, status, activityAt and the project (custom name over display name, root path), null when absent", () => {
    const full = workspaceEntry({
      id: "wks_w",
      name: "feature",
      title: null,
      workspaceDirectory: "/srv/app-feature",
      projectRootPath: "/srv/app",
      workspaceKind: "worktree",
      status: "running",
      activityAt: "2026-12-01T09:00:00.000Z",
      projectId: "proj_1",
      projectDisplayName: "app",
      projectCustomName: "The App",
    });
    expect(full).toEqual({
      id: "wks_w",
      name: "feature",
      path: "/srv/app-feature",
      kind: "worktree",
      status: "running",
      activityAt: "2026-12-01T09:00:00.000Z",
      project: { id: "proj_1", name: "The App", root: "/srv/app" },
    });
    expect(workspaceEntry({ id: "x", name: "x", projectRootPath: "/srv/x", projectId: "p", projectDisplayName: "x", projectCustomName: null }).project.name).toBe("x");
    expect(app).toMatchObject({ kind: null, status: null, activityAt: null });
  });

  test("By name: by name first, then by title, then by host path", () => {
    expect(matchWorkspace([app, lib], "Library")?.id).toBe("wks_lib");
    expect(matchWorkspace([app, lib], "lib")?.id).toBe("wks_lib");
    expect(matchWorkspace([app, lib], "/srv/lib/")?.id).toBe("wks_lib");
    expect(matchWorkspace([app, named], "/srv/app")?.id).toBe("wks_odd");
    expect(matchWorkspace([app, lib], "nope")).toBeUndefined();
    expect(workspaceAt([app, lib], "/srv/app")?.id).toBe("wks_app");
  });

  test("Unknown: the message names the value and lists the workspaces", () => {
    expect(unknownWorkspaceMessage("10.0.0.5:6767", "nope", [app, lib])).toBe("Paseo at 10.0.0.5:6767 has no workspace named or titled nope, or at that path; its workspaces: app (/srv/app), lib (/srv/lib)");
    expect(workspaceRequiredMessage("10.0.0.5:6767")).toBe(
      "Paseo at 10.0.0.5:6767 is on another machine; choose a workspace for this session (the Workspace option, or `--workspace <name>` in the bridge's arguments)",
    );
  });
});

describe("The Workspace option's plan", () => {
  const chat1 = workspaceEntry({ id: "wks_c1", name: "Fix the login bug", title: "Login fix", workspaceDirectory: "/work/app", projectRootPath: "/work/app" });
  const chat2 = workspaceEntry({ id: "wks_c2", name: "Release notes", title: null, workspaceDirectory: "/work/app", projectRootPath: "/work/app" });
  const lib = workspaceEntry({ id: "wks_lib", name: "lib", title: null, workspaceDirectory: "/work/lib", projectRootPath: "/work/lib" });
  const all = [chat1, chat2, lib];
  const plan = (input: Partial<PlanInput>) => planWorkspaces({ cwd: "/work/app", remote: false, cwdUsable: true, workspaces: all, named: undefined, scope: "folder", target: "t", ...input });

  test("Local: a new workspace in the client's folder is the default, then the workspaces of that folder to join", () => {
    const result = plan({});
    expect(result).toEqual({ newFolders: [{ value: "new", path: "/work/app" }], joinable: [chat1, chat2], selected: "new", cliProblem: null });
  });

  test("Local, a folder that is no workspace yet: still a new workspace there, nothing to join", () => {
    expect(plan({ cwd: "/work/fresh" })).toMatchObject({ selected: "new", joinable: [], newFolders: [{ value: "new", path: "/work/fresh" }] });
  });

  test("--workspaces all lists every workspace on the daemon, locally too", () => {
    expect(plan({ scope: "all" }).joinable).toEqual(all);
  });

  test("Local: the client's folder wins over --workspace, which serves only when the folder cannot be read", () => {
    expect(plan({ named: "lib" })).toMatchObject({ selected: "new", cliProblem: null });
    const fallback = plan({ named: "lib", cwdUsable: false });
    expect(fallback.selected).toBe("new:/work/lib");
    expect(fallback.newFolders).toEqual([{ value: "new", path: "/work/app" }, { value: "new:/work/lib", path: "/work/lib" }]);
    expect(fallback.joinable).toEqual([lib]);
  });

  test("--workspace names a folder by a workspace's name, title or path", () => {
    for (const named of ["lib", "Login fix", "/work/app/"]) expect(plan({ remote: true, named }).selected).toBe(named === "lib" ? "new:/work/lib" : "new:/work/app");
  });

  test("An unknown --workspace is a problem only where it would serve", () => {
    expect(plan({ named: "nope" }).cliProblem).toBeNull();
    expect(plan({ named: "nope", cwdUsable: false }).cliProblem).toContain("nope");
    expect(plan({ named: "nope", remote: true })).toMatchObject({ selected: "", cliProblem: expect.stringContaining("nope") });
  });

  test("Remote: every workspace to join, one new-workspace entry per distinct path, nothing selected", () => {
    const result = plan({ remote: true, cwd: "/home/m/elsewhere", cwdUsable: false, scope: "folder" });
    expect(result.joinable).toEqual(all);
    expect(result.newFolders).toEqual([{ value: "new:/work/app", path: "/work/app" }, { value: "new:/work/lib", path: "/work/lib" }]);
    expect(result.selected).toBe("");
  });

  test("Remote: a project root that is no workspace's path is offered too, once", () => {
    const wt = workspaceEntry({ id: "wks_wt", name: "wt", workspaceDirectory: "/work/app-wt", projectRootPath: "/work/app", projectId: "p", projectDisplayName: "app" });
    const result = plan({ remote: true, cwd: "/x", cwdUsable: false, workspaces: [wt, chat1] });
    expect(result.newFolders.map((f) => f.value)).toEqual(["new:/work/app-wt", "new:/work/app"]);
  });

  test("Remote with --workspace: only that folder is offered for a new workspace, and it is selected", () => {
    expect(plan({ remote: true, named: "lib" })).toMatchObject({ newFolders: [{ value: "new:/work/lib", path: "/work/lib" }], selected: "new:/work/lib", joinable: all });
  });

  test("The option: new entries first, then each workspace by its title (else name) with its path", () => {
    const option = workspaceOptionOf({ ...plan({}), choices: plan({}).joinable }) as { options: unknown[]; currentValue: string };
    expect(option.currentValue).toBe("new");
    expect(option.options).toEqual([
      { value: "new", name: "New workspace in /work/app" },
      { value: "wks_c1", name: "Login fix", description: "/work/app" },
      { value: "wks_c2", name: "Release notes", description: "/work/app" },
    ]);
    const remote = workspaceOptionOf({ ...plan({ remote: true }), choices: all, none: "No workspace chosen" }) as { options: { value: string }[] };
    expect(remote.options.map((o) => o.value)).toEqual(["", "new:/work/app", "new:/work/lib", "wks_c1", "wks_c2", "wks_lib"]);
  });
});
