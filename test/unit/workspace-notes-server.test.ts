import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createWorkspaceNotesStore, registerWorkspaceNotes } from "../../server/workspace-notes";

const dirs: string[] = [];

function tempNotesPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "bp-notes-"));
  dirs.push(dir);
  return join(dir, "workspace-notes.json");
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("workspace notes store and server handlers", () => {
  it("persists trimmed notes atomically, survives reload, and deletes on blank text", async () => {
    const filePath = tempNotesPath();
    let tick = 0;
    const store = createWorkspaceNotesStore(filePath, () => `2026-12-08T00:00:0${tick++}.000Z`);

    await expect(store.list()).resolves.toEqual({ notes: {}, revision: 0 });

    const saved = await store.set("wks_1", "  Line 1\nLine 2  ");
    expect(saved).toEqual({
      workspaceId: "wks_1",
      note: { text: "Line 1\nLine 2", updatedAt: "2026-12-08T00:00:00.000Z" },
      revision: 1,
    });

    const reloaded = createWorkspaceNotesStore(filePath);
    await expect(reloaded.list()).resolves.toEqual({
      notes: { wks_1: { text: "Line 1\nLine 2", updatedAt: "2026-12-08T00:00:00.000Z" } },
      revision: 0,
    });

    const removed = await store.set("wks_1", "   \n ");
    expect(removed).toEqual({ workspaceId: "wks_1", note: null, revision: 2 });
    await expect(store.list()).resolves.toEqual({ notes: {}, revision: 2 });

    const afterDelete = createWorkspaceNotesStore(filePath);
    await expect(afterDelete.list()).resolves.toEqual({ notes: {}, revision: 0 });
  });

  it("ignores corrupt stored JSON gracefully", async () => {
    const filePath = tempNotesPath();
    writeFileSync(filePath, "{not valid json", "utf8");
    const store = createWorkspaceNotesStore(filePath);
    await expect(store.list()).resolves.toEqual({ notes: {}, revision: 0 });
  });

  it("registers list, set, and synchronous watch handlers and stops pushing after abort", async () => {
    const filePath = tempNotesPath();
    const store = createWorkspaceNotesStore(filePath, () => "2026-12-08T08:00:00.000Z");
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const server = {
      handle(contract: { name: string }, handler: (...args: unknown[]) => unknown) {
        handlers.set(contract.name, handler);
        return () => handlers.delete(contract.name);
      },
    } as unknown as PluginServerContext;

    registerWorkspaceNotes(server, store);
    expect([...handlers.keys()].sort()).toEqual(["notes.list", "notes.set", "notes.watch"]);

    const controller = new AbortController();
    const push = vi.fn(async () => {});
    const watchResult = handlers.get("notes.watch")!({}, { push, signal: controller.signal });
    // Subscription handlers must stay synchronous (`undefined`), not return a Promise.
    expect(watchResult).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(push).toHaveBeenCalledWith({ notes: {}, revision: 0 });

    const setResult = await handlers.get("notes.set")!({ workspaceId: "wks_a", text: "Key research summary" });
    expect(setResult).toEqual({
      workspaceId: "wks_a",
      note: { text: "Key research summary", updatedAt: "2026-12-08T08:00:00.000Z" },
      revision: 1,
    });
    expect(push).toHaveBeenLastCalledWith({
      notes: { wks_a: { text: "Key research summary", updatedAt: "2026-12-08T08:00:00.000Z" } },
      revision: 1,
    });

    const listResult = await handlers.get("notes.list")!({});
    expect(listResult).toEqual({
      notes: { wks_a: { text: "Key research summary", updatedAt: "2026-12-08T08:00:00.000Z" } },
      revision: 1,
    });

    const countBeforeAbort = push.mock.calls.length;
    controller.abort();
    await handlers.get("notes.set")!({ workspaceId: "wks_b", text: "After abort" });
    expect(push.mock.calls.length).toBe(countBeforeAbort);
  });
});
