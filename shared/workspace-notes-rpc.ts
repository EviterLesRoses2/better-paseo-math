import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const MAX_WORKSPACE_NOTE_LENGTH = 10_000;

export const workspaceNoteSchema = z.object({
  text: z.string(),
  updatedAt: z.string(),
});
export type WorkspaceNote = z.infer<typeof workspaceNoteSchema>;

export const workspaceNotesSnapshotSchema = z.object({
  notes: z.record(z.string(), workspaceNoteSchema),
  revision: z.number().int().nonnegative(),
});
export type WorkspaceNotesSnapshot = z.infer<typeof workspaceNotesSnapshotSchema>;

export const workspaceNotesListRpc = defineRpc({
  name: "notes.list",
  input: z.object({}),
  output: workspaceNotesSnapshotSchema,
});

export const workspaceNotesSetRpc = defineRpc({
  name: "notes.set",
  input: z.object({
    workspaceId: z.string().min(1),
    text: z.string().max(MAX_WORKSPACE_NOTE_LENGTH),
  }),
  output: z.object({
    workspaceId: z.string(),
    note: workspaceNoteSchema.nullable(),
    revision: z.number().int().nonnegative(),
  }),
});
export type WorkspaceNotesSetResult = z.infer<typeof workspaceNotesSetRpc.output>;

export const workspaceNotesWatchSub = defineSubscription({
  name: "notes.watch",
  input: z.object({}),
  event: workspaceNotesSnapshotSchema,
});
