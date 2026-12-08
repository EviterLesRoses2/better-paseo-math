import { useCallback, useEffect, useId, useMemo, useSyncExternalStore } from "react";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  workspaceNotesListRpc,
  workspaceNotesSetRpc,
  workspaceNotesWatchSub,
  type WorkspaceNote,
  type WorkspaceNotesSetResult,
  type WorkspaceNotesSnapshot,
} from "../../shared/workspace-notes-rpc";

export type WorkspaceNoteModalMode = "view" | "edit";

export interface WorkspaceNoteModalRequest {
  workspaceId: string;
  mode?: WorkspaceNoteModalMode;
}

type RpcCaller = PluginClientContext["rpc"];
type SubscribeFn = PluginClientContext["subscribe"];

let notes: Record<string, WorkspaceNote> = {};
let revision = -1;
let installedGeneration = 0;
let activeRpc: RpcCaller | null = null;
let activeSubscribe: SubscribeFn | null = null;
let watchHandle: { release(): Promise<void> } | null = null;
let loadStarted = false;
let modalRequest: WorkspaceNoteModalRequest | null = null;
let onObservedWorkspace: ((workspaceId: string) => void) | null = null;

const perWorkspaceListeners = new Map<string, Set<() => void>>();
const observedWorkspaces = new Set<string>();
const modalSurfaces = new Map<string, () => void>();

function notifyWorkspace(workspaceId: string): void {
  for (const listener of perWorkspaceListeners.get(workspaceId) ?? []) listener();
}

function notifyAllNotes(previous: Record<string, WorkspaceNote>, next: Record<string, WorkspaceNote>): void {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const id of keys) {
    const a = previous[id];
    const b = next[id];
    if (a?.text !== b?.text || a?.updatedAt !== b?.updatedAt) {
      notifyWorkspace(id);
    }
  }
}

function notifyModalSurfaces(): void {
  for (const notify of modalSurfaces.values()) notify();
}

function applySnapshot(snapshot: WorkspaceNotesSnapshot): void {
  if (!snapshot || typeof snapshot.revision !== "number") return;
  if (snapshot.revision < revision) return;
  const previous = notes;
  const next: Record<string, WorkspaceNote> = {};
  for (const [id, note] of Object.entries(snapshot.notes ?? {})) {
    if (id && note && typeof note.text === "string" && note.text.trim()) {
      next[id] = note;
    }
  }
  notes = next;
  revision = snapshot.revision;
  notifyAllNotes(previous, next);
}

export function ensureWorkspaceNotesLoaded(): void {
  if (loadStarted) return;
  const rpc = activeRpc;
  const subscribe = activeSubscribe;
  if (!rpc && !subscribe) return;
  loadStarted = true;
  const generation = installedGeneration;

  if (typeof subscribe === "function") {
    try {
      watchHandle = subscribe(
        workspaceNotesWatchSub,
        {},
        (event) => {
          if (generation !== installedGeneration) return;
          applySnapshot(event);
        },
      );
    } catch {
      watchHandle = null;
    }
  }

  if (typeof rpc === "function") {
    void Promise.resolve(rpc(workspaceNotesListRpc, {}))
      .then((snapshot) => {
        if (generation !== installedGeneration) return;
        applySnapshot(snapshot);
      })
      .catch(() => {});
  }
}

export function installWorkspaceNotesStore(
  client: Pick<PluginClientContext, "rpc"> & Partial<Pick<PluginClientContext, "subscribe">>,
  options: {
    eager?: boolean;
    onObserveWorkspace?: (workspaceId: string) => void;
  } = {},
): () => void {
  installedGeneration += 1;
  const generation = installedGeneration;
  activeRpc = typeof client.rpc === "function" ? client.rpc.bind(client) : null;
  activeSubscribe = typeof client.subscribe === "function" ? client.subscribe.bind(client) : null;
  onObservedWorkspace = options.onObserveWorkspace ?? null;
  loadStarted = false;
  watchHandle = null;

  if (options.eager) ensureWorkspaceNotesLoaded();

  return () => {
    if (generation !== installedGeneration) return;
    installedGeneration += 1;
    const handle = watchHandle as { release?: () => Promise<void> } | null;
    watchHandle = null;
    if (handle && typeof handle.release === "function") void handle.release().catch(() => {});
    activeRpc = null;
    activeSubscribe = null;
    onObservedWorkspace = null;
    loadStarted = false;
    const previous = notes;
    notes = {};
    revision = -1;
    observedWorkspaces.clear();
    modalRequest = null;
    notifyAllNotes(previous, {});
    notifyModalSurfaces();
  };
}

export function resetWorkspaceNotesStore(): void {
  installedGeneration += 1;
  const handle = watchHandle as { release?: () => Promise<void> } | null;
  watchHandle = null;
  if (handle && typeof handle.release === "function") void handle.release().catch(() => {});
  activeRpc = null;
  activeSubscribe = null;
  onObservedWorkspace = null;
  loadStarted = false;
  notes = {};
  revision = -1;
  observedWorkspaces.clear();
  modalRequest = null;
  perWorkspaceListeners.clear();
  notifyModalSurfaces();
}

export function registerObservedWorkspace(workspaceId: string): void {
  if (!workspaceId) return;
  observedWorkspaces.add(workspaceId);
  onObservedWorkspace?.(workspaceId);
}

export function listObservedWorkspaces(): readonly string[] {
  return [...observedWorkspaces];
}

export function getWorkspaceNote(workspaceId: string): WorkspaceNote | null {
  return notes[workspaceId] ?? null;
}

export function useWorkspaceNote(workspaceId: string): WorkspaceNote | null {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!workspaceId) return () => {};
      let set = perWorkspaceListeners.get(workspaceId);
      if (!set) perWorkspaceListeners.set(workspaceId, set = new Set());
      set.add(listener);
      return () => {
        set.delete(listener);
        if (!set.size) perWorkspaceListeners.delete(workspaceId);
      };
    },
    [workspaceId],
  );
  const read = useCallback(() => (workspaceId ? notes[workspaceId] ?? null : null), [workspaceId]);
  const note = useSyncExternalStore(subscribe, read, read);

  useEffect(() => {
    if (workspaceId) ensureWorkspaceNotesLoaded();
  }, [workspaceId]);

  return note;
}

export async function saveWorkspaceNote(
  workspaceId: string,
  text: string,
  rpcOverride?: RpcCaller,
): Promise<WorkspaceNotesSetResult> {
  const rpc = rpcOverride ?? activeRpc;
  if (!rpc) throw new Error("Workspace notes RPC is unavailable.");
  const trimmed = text.trim();
  const previous = notes[workspaceId];
  const optimistic = trimmed ? { text: trimmed, updatedAt: new Date().toISOString() } : undefined;
  if (optimistic) notes = { ...notes, [workspaceId]: optimistic };
  else if (previous) {
    const rest = { ...notes };
    delete rest[workspaceId];
    notes = rest;
  }
  notifyWorkspace(workspaceId);

  try {
    const result = await rpc(workspaceNotesSetRpc, { workspaceId, text: trimmed });
    if (result.revision >= revision) {
      revision = result.revision;
      if (result.note) {
        notes = { ...notes, [workspaceId]: result.note };
      } else {
        const rest = { ...notes };
        delete rest[workspaceId];
        notes = rest;
      }
      notifyWorkspace(workspaceId);
    }
    return result;
  } catch (error) {
    if (notes[workspaceId] === optimistic) {
      if (previous) notes = { ...notes, [workspaceId]: previous };
      else {
        const rest = { ...notes };
        delete rest[workspaceId];
        notes = rest;
      }
      notifyWorkspace(workspaceId);
    }
    throw error;
  }
}

export function openWorkspaceNoteModal(workspaceId: string, mode?: WorkspaceNoteModalMode): void {
  if (!workspaceId) return;
  ensureWorkspaceNotesLoaded();
  modalRequest = { workspaceId, ...(mode ? { mode } : {}) };
  notifyModalSurfaces();
}

export function closeWorkspaceNoteModal(expected?: WorkspaceNoteModalRequest): void {
  if (expected && modalRequest !== expected) return;
  modalRequest = null;
  notifyModalSurfaces();
}

export function useWorkspaceNoteModalRequest(): WorkspaceNoteModalRequest | null {
  const id = useId();
  const [subscribe, getSnapshot] = useMemo(
    () => [
      (listener: () => void) => {
        modalSurfaces.set(id, listener);
        return () => {
          const wasFirst = modalSurfaces.keys().next().value === id;
          modalSurfaces.delete(id);
          if (wasFirst) modalSurfaces.values().next().value?.();
        };
      },
      () => (modalSurfaces.keys().next().value === id ? modalRequest : null),
    ] as const,
    [id],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
