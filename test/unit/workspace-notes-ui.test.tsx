import React from "react";
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./helpers/quiet-renderer";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  subscribe: vi.fn(),
  show: vi.fn(),
  error: vi.fn(),
  copyText: vi.fn(async () => {}),
  workspaceTitle: "Test Workspace",
}));

vi.mock("react-native", () => import("./helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client", () => ({
  useWorkspace: (_id: string, select: (workspace: { id: string; name: string; title: string | null }) => unknown) =>
    select({ id: "wks_1", name: "fallback", title: state.workspaceTitle }),
  useRpc: () => state.rpc,
  useToast: () => ({ show: state.show, error: state.error }),
  defineTranslations: (def: { resources: Record<string, Record<string, string>> }) => ({
    message: (key: string) => def.resources.en?.[key] ?? key,
  }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const host = (name: string) => (props: Record<string, unknown>) => React.createElement(name, props, props.children as React.ReactNode);
  return {
    Icon: host("Icon"),
    Modal: Object.assign(host("AppModal"), { Content: host("ModalContent") }),
    ScrollView: host("HostScrollView"),
    TextInput: host("TextInput"),
    WorkspaceRowBadge: host("WorkspaceRowBadge"),
    copyText: state.copyText,
    useToast: () => ({ show: state.show, error: state.error }),
  };
});

import type { PluginClientContext } from "@getpaseo/plugin/client";
import { updateEnhancerPreferences } from "../../client/preferences";
import {
  installWorkspaceNotesStore,
  openWorkspaceNoteModal,
  resetWorkspaceNotesStore,
} from "../../client/state/workspace-notes-store";
import { WorkspaceNoteRowBadge, contributeWorkspaceNotes } from "../../client/workspace-notes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const theme = {
  colors: {
    surface0: "#fff",
    surface1: "#f5f5f5",
    surface2: "#e8e8e8",
    border: "#ddd",
    foreground: "#111",
    foregroundMuted: "#666",
    accent: "#06f",
    accentForeground: "#fff",
    statusSuccess: "#080",
    statusWarning: "#a60",
    statusDanger: "#d00",
  },
};
const host = { id: "host_1", label: "Local" };
const layout = { compact: false, platform: "web" as const };

let renderer: ReactTestRenderer | undefined;
const hosts = (type: string) => renderer!.root.findAllByType(type as never);
const control = (label: string) => hosts("Pressable").find((item) => item.props.accessibilityLabel === label)!;
const press = async (item: ReactTestInstance, event?: unknown) => {
  await act(async () => {
    item.props.onPress(event);
  });
};

beforeEach(() => {
  vi.resetAllMocks();
  resetWorkspaceNotesStore();
  updateEnhancerPreferences({ language: "en" });
  state.workspaceTitle = "Test Workspace";
  state.copyText.mockResolvedValue(undefined);
});

afterEach(() => {
  if (renderer) act(() => renderer!.unmount());
  renderer = undefined;
  resetWorkspaceNotesStore();
  updateEnhancerPreferences({ language: "system" });
});

describe("workspace notes UI", () => {
  it("renders nothing in the sidebar when a workspace has no note, and shows a clickable icon when one exists", async () => {
    let pushSnapshot: ((snapshot: { notes: Record<string, { text: string; updatedAt: string }>; revision: number }) => void) | undefined;
    state.rpc.mockResolvedValue({ notes: {}, revision: 0 });
    state.subscribe.mockImplementation((_contract, _input, onEvent) => {
      pushSnapshot = onEvent;
      return { ready: Promise.resolve(), release: vi.fn(async () => {}) };
    });

    const cleanup = installWorkspaceNotesStore({ rpc: state.rpc, subscribe: state.subscribe } as never, { eager: true });
    await act(async () => {
      renderer = TestRenderer.create(<WorkspaceNoteRowBadge workspaceId="wks_1" theme={theme} host={host} layout={layout} />);
    });
    expect(hosts("Pressable")).toHaveLength(0);
    expect(hosts("WorkspaceRowBadge")).toHaveLength(0);

    await act(async () => {
      pushSnapshot?.({
        notes: { wks_1: { text: "First conclusion\nSecond point", updatedAt: "2026-12-08T08:30:00.000Z" } },
        revision: 1,
      });
    });

    expect(hosts("WorkspaceRowBadge")).toHaveLength(1);
    const badgeButton = hosts("Pressable")[0]!;
    expect(badgeButton.props.style).toEqual(expect.arrayContaining([expect.objectContaining({ marginLeft: "auto" })]));

    const stopPropagationIn = vi.fn();
    const stopPropagationPress = vi.fn();
    act(() => {
      badgeButton.props.onPressIn({ stopPropagation: stopPropagationIn });
    });
    await press(badgeButton, { stopPropagation: stopPropagationPress });
    expect(stopPropagationIn).toHaveBeenCalledOnce();
    expect(stopPropagationPress).toHaveBeenCalledOnce();

    expect(hosts("AppModal")).toHaveLength(1);
    expect(hosts("Text").some((node) => node.props.children === "First conclusion\nSecond point")).toBe(true);
    expect(hosts("Text").some((node) => node.props.children === "Test Workspace")).toBe(true);

    // Copy, then switch to Edit mode, save updated note, then delete.
    await press(control("Copy"));
    expect(state.copyText).toHaveBeenCalledWith("First conclusion\nSecond point");

    await press(control("Edit"));
    const input = hosts("TextInput")[0]!;
    expect(input.props.value).toBe("First conclusion\nSecond point");
    act(() => {
      input.props.onChangeText("Updated summary");
    });
    state.rpc.mockResolvedValueOnce({
      workspaceId: "wks_1",
      note: { text: "Updated summary", updatedAt: "2026-12-08T09:00:00.000Z" },
      revision: 2,
    });
    await press(control("Save"));
    expect(state.rpc).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "notes.set" }),
      { workspaceId: "wks_1", text: "Updated summary" },
    );
    expect(hosts("Text").some((node) => node.props.children === "Updated summary")).toBe(true);

    state.rpc.mockResolvedValueOnce({ workspaceId: "wks_1", note: null, revision: 3 });
    await press(control("Delete"));
    expect(state.rpc).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "notes.set" }),
      { workspaceId: "wks_1", text: "" },
    );
    expect(hosts("AppModal")).toHaveLength(0);
    expect(hosts("WorkspaceRowBadge")).toHaveLength(0);

    cleanup();
  });

  it("registers header buttons, badge, Command Center item, and /note slash command and cleans them all up", async () => {
    const headerRemove = vi.fn();
    const headerUpdate = vi.fn();
    const badgeRemove = vi.fn();
    const commandRemove = vi.fn();
    const slashRemove = vi.fn();
    const composerRemove = vi.fn();
    const subRelease = vi.fn(async () => {});
    const watchRelease = vi.fn(async () => {});
    let workspaceEventObserver: { update(msg: unknown): void } | undefined;

    state.rpc.mockResolvedValue({ notes: {}, revision: 0 });
    state.subscribe.mockReturnValue({ ready: Promise.resolve(), release: watchRelease });

    const client = {
      rpc: state.rpc,
      subscribe: state.subscribe,
      paseo: {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [
              { id: "wks_1", background: false },
              { id: "wks_bg", background: true },
            ],
            subscription: {
              subscribe: (obs: { update(msg: unknown): void }) => {
                workspaceEventObserver = obs;
                return () => {};
              },
              release: subRelease,
            },
          })),
        },
      },
      addWorkspaceRowBadgeItem: vi.fn(() => badgeRemove),
      addHeaderButton: vi.fn(() => ({ update: headerUpdate, remove: headerRemove })),
      addCommandCenterItem: vi.fn(() => commandRemove),
      addSlashCommand: vi.fn(() => slashRemove),
      addComposerItem: vi.fn(() => composerRemove),
    };

    const cleanup = contributeWorkspaceNotes(client as unknown as PluginClientContext);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(client.addWorkspaceRowBadgeItem).toHaveBeenCalledWith(expect.objectContaining({ id: "workspace-note", icon: "StickyNote" }));
    expect(client.addHeaderButton).toHaveBeenCalledTimes(1);
    expect(client.addHeaderButton).toHaveBeenCalledWith(expect.objectContaining({ id: "better-paseo-workspace-note", workspaceId: "wks_1" }));

    // A newly created foreground workspace receives a header button via workspace_update.
    act(() => {
      workspaceEventObserver?.update({
        type: "workspace_update",
        payload: { kind: "upsert", workspace: { id: "wks_2", background: false } },
      });
    });
    expect(client.addHeaderButton).toHaveBeenCalledTimes(2);

    // Header button popover works with workspaceId prop directly.
    const buttonDef = (client.addHeaderButton.mock.calls[0] as unknown as [{ button: { icon: React.ComponentType<Record<string, unknown>>; behavior: { Content: React.ComponentType<Record<string, unknown>> } } }])[0].button;
    const closePopover = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(
        <>
          <buttonDef.icon workspaceId="wks_1" context="workspace" size={16} color="#555" theme={theme} host={host} layout={layout} />
          <buttonDef.behavior.Content workspaceId="wks_1" context="workspace" theme={theme} host={host} layout={layout} close={closePopover} />
        </>,
      );
    });
    expect(hosts("TextInput")).toHaveLength(1);

    // Slash command `/note <text>` saves directly without opening a modal.
    const slashDef = (client.addSlashCommand.mock.calls[0] as unknown as [{ name: string; context: string; onSubmit(ctx: unknown): Promise<void> }])[0];
    expect(slashDef.name).toBe("note");
    expect(slashDef.context).toBe("workspace");
    state.rpc.mockResolvedValueOnce({
      workspaceId: "wks_1",
      note: { text: "Quick memo", updatedAt: "2026-12-08T09:10:00.000Z" },
      revision: 1,
    });
    await act(async () => {
      await slashDef.onSubmit({ workspace: { id: "wks_1" }, rpc: state.rpc, args: " Quick memo " });
    });
    expect(state.rpc).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "notes.set" }),
      { workspaceId: "wks_1", text: "Quick memo" },
    );

    // Opening modal directly via helper works too.
    act(() => {
      openWorkspaceNoteModal("wks_1", "view");
    });

    await act(async () => {
      cleanup();
    });
    expect(badgeRemove).toHaveBeenCalledOnce();
    expect(headerRemove).toHaveBeenCalledTimes(2);
    expect(commandRemove).toHaveBeenCalledOnce();
    expect(slashRemove).toHaveBeenCalledOnce();
    expect(composerRemove).toHaveBeenCalledOnce();
    expect(subRelease).toHaveBeenCalledOnce();
    expect(watchRelease).toHaveBeenCalledOnce();
  });
});
