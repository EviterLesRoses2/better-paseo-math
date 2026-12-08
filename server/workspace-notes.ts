import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  workspaceNoteSchema,
  workspaceNotesListRpc,
  workspaceNotesSetRpc,
  workspaceNotesWatchSub,
  type WorkspaceNote,
  type WorkspaceNotesSetResult,
  type WorkspaceNotesSnapshot,
} from "../shared/workspace-notes-rpc";
import { pluginDataDir } from "./plugin-data";

const storedNotesFileSchema = z.object({
  version: z.literal(1),
  notes: z.record(z.string(), workspaceNoteSchema),
});

export function defaultWorkspaceNotesPath(): string {
  return join(pluginDataDir(), "workspace-notes.json");
}

function isMissingError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT");
}

function cloneNotes(notes: Record<string, WorkspaceNote>): Record<string, WorkspaceNote> {
  const copy: Record<string, WorkspaceNote> = {};
  for (const [id, note] of Object.entries(notes)) {
    copy[id] = { text: note.text, updatedAt: note.updatedAt };
  }
  return copy;
}

async function readNotesFile(filePath: string): Promise<Record<string, WorkspaceNote>> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isMissingError(error)) return {};
    throw error;
  }
  try {
    const parsed = storedNotesFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return {};
    const cleaned: Record<string, WorkspaceNote> = {};
    for (const [id, note] of Object.entries(parsed.data.notes)) {
      const trimmed = note.text.trim();
      if (id && trimmed) cleaned[id] = { text: trimmed, updatedAt: note.updatedAt };
    }
    return cleaned;
  } catch {
    return {};
  }
}

async function writeNotesFile(filePath: string, notes: Record<string, WorkspaceNote>): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const payload = JSON.stringify({ version: 1, notes }, null, 2);
  try {
    await writeFile(tempPath, payload, "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export interface WorkspaceNotesStore {
  list(): Promise<WorkspaceNotesSnapshot>;
  set(workspaceId: string, text: string): Promise<WorkspaceNotesSetResult>;
  subscribe(listener: (snapshot: WorkspaceNotesSnapshot) => void): () => void;
}

export function createWorkspaceNotesStore(
  filePath = defaultWorkspaceNotesPath(),
  now: () => string = () => new Date().toISOString(),
): WorkspaceNotesStore {
  let loaded: Record<string, WorkspaceNote> | null = null;
  let loadPromise: Promise<Record<string, WorkspaceNote>> | null = null;
  let writeQueue: Promise<unknown> = Promise.resolve();
  let revision = 0;
  const listeners = new Set<(snapshot: WorkspaceNotesSnapshot) => void>();

  async function ensureLoaded(): Promise<Record<string, WorkspaceNote>> {
    if (loaded) return loaded;
    loadPromise ??= readNotesFile(filePath).then((notes) => {
      loaded = notes;
      return notes;
    });
    return loadPromise;
  }

  function snapshotOf(notes: Record<string, WorkspaceNote>): WorkspaceNotesSnapshot {
    return { notes: cloneNotes(notes), revision };
  }

  function notify(snapshot: WorkspaceNotesSnapshot): void {
    for (const listener of listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore isolated subscriber failures.
      }
    }
  }

  return {
    async list(): Promise<WorkspaceNotesSnapshot> {
      const notes = await ensureLoaded();
      return snapshotOf(notes);
    },
    set(workspaceId: string, text: string): Promise<WorkspaceNotesSetResult> {
      const run = writeQueue.then(async () => {
        const notes = await ensureLoaded();
        const trimmed = text.trim();
        const next: Record<string, WorkspaceNote> = cloneNotes(notes);
        let note: WorkspaceNote | null = null;
        if (trimmed) {
          note = { text: trimmed, updatedAt: now() };
          next[workspaceId] = note;
        } else {
          delete next[workspaceId];
        }
        await writeNotesFile(filePath, next);
        loaded = next;
        revision += 1;
        notify(snapshotOf(next));
        return { workspaceId, note, revision };
      });
      writeQueue = run.catch(() => {});
      return run;
    },
    subscribe(listener: (snapshot: WorkspaceNotesSnapshot) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function registerWorkspaceNotes(server: PluginServerContext, store = createWorkspaceNotesStore()): WorkspaceNotesStore {
  server.handle(workspaceNotesListRpc, () => store.list());
  server.handle(workspaceNotesSetRpc, ({ workspaceId, text }) => store.set(workspaceId, text));
  // Subscription handlers must stay synchronous (`void`), otherwise the resolved Promise closes the stream immediately.
  server.handle(workspaceNotesWatchSub, (_input, { push, signal }) => {
    const unsubscribe = store.subscribe((snapshot) => {
      if (!signal.aborted) void push(snapshot);
    });
    signal.addEventListener("abort", unsubscribe, { once: true });
    void store.list()
      .then((snapshot) => {
        if (!signal.aborted) void push(snapshot);
      })
      .catch(() => {});
  });
  return store;
}
