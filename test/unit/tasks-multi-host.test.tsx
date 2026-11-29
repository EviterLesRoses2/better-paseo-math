import React from "react";
import { StyleSheet } from "react-native";
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./helpers/quiet-renderer";

const runtime = vi.hoisted(() => {
  const hostToast = { show: vi.fn(), error: vi.fn() };
  const clipboard = { copyText: vi.fn(async (_text: string) => {}) };
  const reveal = vi.fn(async () => ({ revealed: null, error: null }));
  const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>();
  return {
    hostToast,
    clipboard,
    reveal,
    rpcHandlers,
    paseo: {} as object,
    hosts: [] as Array<{ serverId: string; label: string; status: "idle" | "connecting" | "online" | "offline" | "error" }>,
    clients: new Map<string, object>(),
    settings: null as Record<string, unknown> | null,
    language: "en" as "en" | "zh",
    hover: false,
  };
});

vi.mock("react-native", async () => {
  const rn = await import("./helpers/rn-mock");
  const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
  return {
    ...rn,
    AppState,
    LayoutAnimation: { configureNext: vi.fn() },
    findNodeHandle: (node: { nativeTag?: number } | null) => node?.nativeTag ?? null,
    default: { ...rn.default, AppState },
  };
});

vi.mock("../../client/ui/use-input-capabilities", async (original) => {
  const actual = await original<typeof import("../../client/ui/use-input-capabilities")>();
  return {
    ...actual,
    useInputCapabilities: (compact?: boolean) => {
      const capabilities = actual.useInputCapabilities(compact);
      return runtime.hover ? { ...capabilities, hover: true, touch: false } : capabilities;
    },
  };
});

vi.mock("@getpaseo/plugin/client", async (original) => {
  const actual = await original<object>();
  return {
    ...actual,
    usePaseo: () => runtime.paseo,
    useHosts: () => runtime.hosts,
    getPaseoClient: (serverId: string) => {
      const client = runtime.clients.get(serverId);
      if (!client) throw new Error(`Missing client for ${serverId}`);
      return client;
    },
    useRpc: (contract: { name: string }) => async (input: unknown) => {
      if (contract.name === "tasks.reveal-path") return runtime.reveal();
      const handler = runtime.rpcHandlers.get(contract.name);
      if (handler) return handler(input);
      if (contract.name === "tasks.availability") {
        const ids = (input as { agentIds?: string[] })?.agentIds ?? [];
        return { entries: ids.map((agentId) => ({ agentId, availability: { issue: null, blocked: {} } })) };
      }
      if (contract.name === "tasks.capabilities") {
        return { stop: true, read: true, hostId: "host-a" };
      }
      if (contract.name === "tasks.stopped") return { entries: [] };
      if (contract.name === "tasks.reads") return { reads: [] };
      if (contract.name === "tasks.unreads") return { unreads: [] };
      if (contract.name === "tasks.labels") return { labels: [] };
      if (contract.name === "tasks.parent-origins") return { origins: [] };
      if (contract.name === "tasks.subagents") return { subagents: [] };
      if (contract.name === "tasks.last-turns") return { entries: [] };
      if (contract.name === "tasks.project-icons") return { icons: [] };
      if (contract.name === "tasks.session-tokens") return { tokens: [] };
      if (contract.name === "tasks.error-dismissals") return { dismissals: [] };
      if (contract.name === "tasks.stop") return { ok: true, stopped: [] };
      if (contract.name === "tasks.read") return { ok: true };
      if (contract.name === "tasks.unread") return { ok: true };
      if (contract.name === "tasks.unarchive") return { ok: true };
      if (contract.name === "title-generation.update") return { title: "Updated" };
      return {};
    },
    useSettings: (definition?: { id?: string }) => {
      if (definition?.id === "title-generation") {
        return {
          status: "ready",
          values: { enabled: true, afterFirstReply: true, customModel: false, provider: "claude", model: "claude-haiku", prompt: "Title" },
          revision: "1",
          saving: false,
          saveError: null,
          save: vi.fn(async () => true),
          reload: vi.fn(async () => {}),
        };
      }
      return runtime.settings
        ? { status: "ready", values: runtime.settings, revision: "1", saving: false, saveError: null, save: vi.fn(async () => true), reload: vi.fn(async () => {}) }
        : { status: "loading" };
    },
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const rn = await import("./helpers/rn-mock");
  function FlatList(props: Record<string, unknown>) {
    const data = (props.data as unknown[]) ?? [];
    const render = props.renderItem as (info: { item: unknown; index: number }) => React.ReactNode;
    const key = props.keyExtractor as (item: unknown, index: number) => string;
    return React.createElement(
      "FlatList",
      props,
      data.length
        ? data.map((item, index) => React.createElement(React.Fragment, { key: key(item, index) }, render({ item, index })))
        : (props.ListEmptyComponent as React.ReactNode),
      props.ListFooterComponent as React.ReactNode,
    );
  }
  function Modal(props: Record<string, unknown> & { children?: React.ReactNode }) {
    return props.open ? React.createElement("Modal", { title: props.title }, props.children) : null;
  }
  Modal.Content = (props: Record<string, unknown> & { children?: React.ReactNode }) =>
    React.createElement("ModalContent", { contentContainerStyle: props.contentContainerStyle }, props.children, props.footer as React.ReactNode);
  Modal.supportsFooter = false;
  return {
    Icon: (props: Record<string, unknown>) => React.createElement("Icon", props),
    FlatList,
    Modal,
    ScrollView: rn.ScrollView,
    TextInput: rn.TextInput,
    SidebarRow: (props: Record<string, unknown> & { trailing?: React.ReactNode }) =>
      React.createElement("SidebarRow", { label: props.label, active: props.active, onPress: props.onPress }, props.trailing),
    copyText: runtime.clipboard.copyText,
    useToast: () => runtime.hostToast,
  };
});

import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { PaseoApi } from "@getpaseo/client";
import { DEFAULT_TASKS_SETTINGS, CARD_FIELDS, CARD_PRESETS, TASKS_SETTINGS } from "../../shared/tasks-settings";
import * as todoSummary from "../../client/tasks/data/todo-summary";
import { contributeTasks } from "../../client/tasks/contribute";
import {
  createHostRpcBridge,
  ensureLocalHostBridge,
  getHostBridge,
  hasHostBridge,
  registerHostBridge,
  resetHostBridgeForTests,
  setLocalBridgeClient,
} from "../../client/tasks/host-bridge";
import { resetBorrowedHostApisForTests, resolveHostApi, useOnlineHosts, type OnlineHostsState } from "../../client/tasks/hosts";
import { filterLanes, type SidebarCounts, type TasksHandle, type TasksSnapshot, type WorkspaceOption } from "../../client/tasks/data";
import {
  mergeSidebarCounts,
  mergeTaskSnapshots,
  stripHostScopePrefix,
} from "../../client/tasks/data/multi-host";
import { useTaskAvailability } from "../../client/tasks/availability";
import {
  respondToPermission,
  useArchiveControl,
  useReadControl,
  useStopControl,
  useUnarchiveControl,
  useUnreadControl,
  type ArchiveControl,
  type ReadControl,
  type StopControl,
  type UnarchiveControl,
  type UnreadControl,
} from "../../client/tasks/actions";
import { useTitleUpdateControl, type TitleUpdateControl } from "../../client/tasks/actions/title-update";
import { cardLayout, TaskCardView, TaskDetailCards } from "../../client/tasks/cards";
import { CardContextMenu } from "../../client/tasks/cards/card-menu";
import { cardStrings } from "../../client/tasks/cards/strings";
import { DesktopFilterBar } from "../../client/tasks/board/filter-bar";
import { FilterSheetBody } from "../../client/tasks/board/filter-sheet";
import { DetailsSidebar } from "../../client/tasks/board/details-sidebar";
import { TasksBoardScreen } from "../../client/tasks/board/board-screen";
import { EMPTY_FILTERS, LANE_ORDER, rawAgentId, type LaneId, type LaneModel, type TaskCard } from "../../client/tasks/model";
import {
  EMPTY_PARAMS,
  UNIFIED_SESSION_KEY,
  consumeBoardOpenTarget,
  requestBoardOpen,
  resetBoardSessions,
} from "../../client/tasks/board/params";
import { activeChips, buildFilterOptions, cardFilterState, filterToCard, groupChips, shownFilterOptions } from "../../client/tasks/board/filter-options";
import { BOARD_STRINGS } from "../../client/tasks/board/strings";
import { TasksSettingsPanel } from "../../client/tasks/settings/tasks-panel";
import { SETTINGS_STRINGS } from "../../client/i18n/settings-page-strings";
import { resetEnhancerPreferences } from "../../client/preferences";
import { sampleCards } from "../../client/tasks/sample-cards";
import type { BoardController } from "../../client/tasks/board/use-board";
import { createFakePaseo, makeAgent, makeWorkspace } from "./helpers/fake-paseo";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const theme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f4f4f5",
    surface2: "#e4e4e7",
    border: "#e2e2e6",
    foreground: "#1b1b1f",
    foregroundMuted: "#6b6b75",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#198754",
    statusWarning: "#a36a00",
    statusDanger: "#d92d20",
  },
} as never;

const settingsTokens = {
  typography: { ui: { size: 14 }, content: { size: 14, lineHeight: 20 } },
  isDark: false,
  fontUi: undefined,
  foreground: "#18181b",
  foregroundMuted: "#62626b",
  foregroundSubtle: "#9a9aa3",
  accent: "#2563eb",
  accentForeground: "#ffffff",
  warning: "#a36a00",
  v2: { surface0: "#ffffff", surface1: "#fafafa", surface2: "#ededef", border: "#e2e2e6" },
} as never;

let renderer: ReactTestRenderer | undefined;

function textOf(node: ReactTestInstance | string): string {
  if (typeof node === "string") return node;
  return node.children.map(textOf).join("");
}

function makeCard(overrides: Partial<TaskCard> = {}): TaskCard {
  const base = sampleCards(Date.parse("2026-10-20T12:00:00Z")).find((c) => c.id === "sample-done")!;
  return {
    ...base,
    id: "agent-1",
    title: "Test task",
    lane: "running",
    status: "running",
    archived: undefined,
    closed: false,
    stoppable: true,
    readable: false,
    hostId: undefined,
    hostLabel: undefined,
    ...overrides,
  };
}

function emptyLanes(seed: Partial<Record<LaneId, TaskCard[]>> = {}): Record<LaneId, LaneModel> {
  const lanes = {} as Record<LaneId, LaneModel>;
  for (const lane of LANE_ORDER) {
    lanes[lane] = { id: lane, cards: seed[lane] ?? [], hasMore: false, initialLoading: false, loading: false };
  }
  return lanes;
}

function makeSnapshot(cardsByLane: Partial<Record<LaneId, TaskCard[]>>, workspaces: WorkspaceOption[] = []): TasksSnapshot {
  const lanes = emptyLanes(cardsByLane);
  const byId = new Map<string, TaskCard>();
  for (const lane of LANE_ORDER) {
    for (const card of lanes[lane].cards) byId.set(card.id, card);
  }
  return {
    lanes,
    counts: {
      needsInput: lanes.needs_input.cards.length,
      running: lanes.running.cards.length,
      review: lanes.review.cards.length,
      done: lanes.done.cards.length,
      archived: lanes.archived.cards.length,
    },
    byId,
    workspaces,
    providers: [{ id: "claude", label: "Claude" }],
    labels: [{ name: "frontend", color: "#8b5cf6" }],
    ready: true,
    error: null,
  };
}

function makeMockBoard(overrides: Partial<BoardController> = {}): BoardController {
  const c1 = makeCard({ id: "a-1", hostId: "host-a", hostLabel: "MacBook Pro", lane: "running", status: "running" });
  const c2 = makeCard({ id: "a-2", hostId: "host-b", hostLabel: "Mac mini", lane: "done", status: "done", stoppable: false });
  const snap = makeSnapshot({ running: [c1], done: [c2] }, [
    { id: "ws-1", name: "main", projectId: "prj-1", projectName: "Repo", hostId: "host-a", hostLabel: "MacBook Pro" },
  ]);
  const tasks: TasksHandle = {
    ...snap,
    hosts: [
      { id: "host-a", label: "MacBook Pro" },
      { id: "host-b", label: "Mac mini" },
    ],
    refresh: vi.fn(async () => "done" as const),
    loadMoreDone: vi.fn(),
    resolveParent: vi.fn(),
    refreshParent: vi.fn(async () => null),
    refreshReads: vi.fn(),
    refreshUnreads: vi.fn(),
    requestProjectIcon: vi.fn(),
  };
  return {
    hostId: "host-a",
    language: "en",
    strings: BOARD_STRINGS.en,
    settings: { ...DEFAULT_TASKS_SETTINGS, enabled: true },
    laneWidth: "default",
    setLaneWidth: vi.fn(),
    showArchived: false,
    setShowArchived: vi.fn(),
    showEmptyGroups: true,
    setShowEmptyGroups: vi.fn(),
    params: { ...EMPTY_PARAMS },
    scope: {},
    setParams: vi.fn(),
    defaults: { hideSubtasks: false, doneWindow: "7d" },
    filters: { ...EMPTY_FILTERS },
    tasks,
    paseo: runtime.paseo as PaseoApi,
    lanes: tasks.lanes,
    searchStatus: { subscribe: () => () => {}, read: () => ({ pending: 0, loaded: 0 }), prompt: () => ({ state: "idle", field: "first" }) } as never,
    searchHistoryLoading: false,
    searchCancelled: false,
    setSearchCancelled: vi.fn(),
    fullConversationSearch: false,
    setFullConversationSearch: vi.fn(),
    cardById: (id) => tasks.byId.get(id),
    hidden: { needs_input: 0, running: 0, review: 0, done: 0, archived: 0 },
    hiddenSubtasks: 0,
    laneOrder: ["needs_input", "running", "review", "done"],
    total: 2,
    fields: { ...CARD_PRESETS.standard.fields, labelLimit: "2" },
    titleLines: "2",
    expandedTodo: new Set(),
    setTodoExpanded: vi.fn(),
    expandedSubtasks: new Set(),
    setSubtasksExpanded: vi.fn(),
    clock: { subscribe: () => () => {}, now: () => Date.parse("2026-10-20T12:00:00Z") },
    visible: true,
    stop: { available: true, canStop: () => true, phase: () => "idle", press: vi.fn(), cancel: vi.fn(), cancelAll: vi.fn(), reconcile: vi.fn(), noteRunning: vi.fn(), stoppedManually: new Set(), restored: new Map() },
    read: { available: true, canRead: () => true, pending: () => false, press: vi.fn(), reconcile: vi.fn() },
    unread: { canUnread: () => true, pending: () => false, press: vi.fn() },
    unarchive: { available: true, canUnarchive: () => true, pending: () => false, press: vi.fn() },
    archive: { pending: () => false, press: vi.fn() },
    callbacks: {
      onOpen: vi.fn(),
      onReveal: vi.fn(),
      onFilter: vi.fn(),
      filterState: (card) => cardFilterState(EMPTY_PARAMS, card, tasks.workspaces, tasks.hosts),
    },
    questionDialog: {
      subscribe: () => () => {},
      get: () => null,
      isSubmitted: () => false,
      markSubmitted: vi.fn(),
      clearSubmitted: vi.fn(),
      open: vi.fn(),
      close: vi.fn(),
      toggle: vi.fn(),
      setOther: vi.fn(),
      fork: () => ({} as never),
    } as never,
    submitQuestions: vi.fn(async () => {}),
    buttonsFor: () => [],
    requestIcon: vi.fn(),
    highlighted: null,
    highlight: vi.fn(),
    toastMessage: vi.fn(),
    notice: null,
    dismissNotice: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  globalThis.sessionStorage?.clear?.();
  resetBoardSessions();
  resetHostBridgeForTests();
  resetBorrowedHostApisForTests();
  resetEnhancerPreferences();
  runtime.paseo = {};
  runtime.hosts = [];
  runtime.clients.clear();
  runtime.rpcHandlers.clear();
  runtime.hostToast.show.mockClear();
  runtime.hostToast.error.mockClear();
  runtime.clipboard.copyText.mockClear();
  runtime.reveal.mockClear();
  runtime.settings = { ...DEFAULT_TASKS_SETTINGS, enabled: true };
  runtime.language = "en";
  runtime.hover = false;
  delete (globalThis as { __rnMockOS?: string }).__rnMockOS;
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  resetHostBridgeForTests();
  resetBorrowedHostApisForTests();
  vi.restoreAllMocks();
});

describe("Multi-host snapshot & sidebar count merging", () => {
  it("merges snapshots across hosts, disambiguates colliding IDs only, and preserves card references", () => {
    const parentUnique = makeCard({
      id: "parent-unique",
      location: { ...makeCard().location, projectId: "prj-unique-a", workspaceId: "ws-unique-a" },
      timing: { ...makeCard().timing, turnStartedAt: "2026-10-20T11:55:00Z" },
    });
    const sharedChildA = makeCard({
      id: "child-shared",
      parent: { id: "agent-shared", title: "Shared parent", missing: false, archived: false },
      children: [{ id: "sub-shared", title: "Sub A", status: "running" }],
      location: { ...makeCard().location, projectId: "prj-shared", workspaceId: "ws-shared" },
      timing: { ...makeCard().timing, turnStartedAt: "2026-10-20T11:50:00Z" },
    });
    const sharedParentA = makeCard({
      id: "agent-shared",
      children: [{ id: "child-shared", title: "Child A", status: "running" }],
      location: { ...makeCard().location, projectId: "prj-shared", workspaceId: "ws-shared" },
      timing: { ...makeCard().timing, turnStartedAt: "2026-10-20T11:45:00Z" },
    });
    const sharedChildB = makeCard({
      id: "child-shared",
      parent: { id: "agent-shared", title: "Shared parent B", missing: false, archived: false },
      location: { ...makeCard().location, projectId: "prj-shared", workspaceId: "ws-shared" },
      timing: { ...makeCard().timing, turnStartedAt: "2026-10-20T11:40:00Z" },
    });
    const sharedParentB = makeCard({
      id: "agent-shared",
      location: { ...makeCard().location, projectId: "prj-shared", workspaceId: "ws-shared" },
      timing: { ...makeCard().timing, turnStartedAt: "2026-10-20T11:35:00Z" },
    });
    const uniqueB = makeCard({
      id: "agent-unique-b",
      lane: "done",
      status: "done",
      stoppable: false,
      location: { ...makeCard().location, projectId: "prj-unique-b", workspaceId: "ws-unique-b" },
      timing: { ...makeCard().timing, lastTurnEndedAt: "2026-10-20T11:58:00Z", updatedAt: "2026-10-20T11:58:00Z" },
    });

    const snapA = makeSnapshot(
      { running: [parentUnique, sharedChildA, sharedParentA] },
      [
        { id: "ws-shared", name: "shared", projectId: "prj-shared", projectName: "Shared" },
        { id: "ws-unique-a", name: "alpha", projectId: "prj-unique-a", projectName: "Alpha" },
      ],
    );
    const snapB = makeSnapshot(
      { running: [sharedChildB, sharedParentB], done: [uniqueB] },
      [
        { id: "ws-shared", name: "shared", projectId: "prj-shared", projectName: "Shared" },
        { id: "ws-unique-b", name: "beta", projectId: "prj-unique-b", projectName: "Beta" },
      ],
    );

    const options = { doneWindow: "7d" as const, includeDone: true, includeArchived: false };
    const entries = [
      { hostId: "host-a", hostLabel: "MacBook Pro", snapshot: snapA },
      { hostId: "host-b", hostLabel: "Mac mini", snapshot: snapB },
    ];
    const merged = mergeTaskSnapshots(entries, options);

    expect(merged.hosts).toEqual([
      { id: "host-a", label: "MacBook Pro" },
      { id: "host-b", label: "Mac mini" },
    ]);
    expect(merged.byId.has("parent-unique")).toBe(true);
    expect(merged.byId.has("agent-unique-b")).toBe(true);
    expect(merged.byId.has("host-a::agent-shared")).toBe(true);
    expect(merged.byId.has("host-b::agent-shared")).toBe(true);
    expect(merged.byId.has("host-a::child-shared")).toBe(true);
    expect(merged.byId.has("host-b::child-shared")).toBe(true);

    const stampedChildA = merged.byId.get("host-a::child-shared")!;
    expect(rawAgentId(stampedChildA)).toBe("child-shared");
    expect(stampedChildA.parent?.id).toBe("host-a::agent-shared");
    expect(stampedChildA.location.workspaceId).toBe("host-a::ws-shared");
    expect(stampedChildA.location.rawWorkspaceId).toBe("ws-shared");
    expect(stampedChildA.location.projectId).toBe("host-a::prj-shared");
    expect(stampedChildA.location.rawProjectId).toBe("prj-shared");
    expect(stampedChildA.hostId).toBe("host-a");
    expect(stampedChildA.hostLabel).toBe("MacBook Pro");

    const stampedUniqueB = merged.byId.get("agent-unique-b")!;
    expect(stampedUniqueB.id).toBe("agent-unique-b");
    expect(stampedUniqueB.location.workspaceId).toBe("ws-unique-b");
    expect(stampedUniqueB.location.projectId).toBe("prj-unique-b");

    expect(merged.workspaces.map((ws) => ws.id).sort()).toEqual([
      "host-a::ws-shared",
      "host-b::ws-shared",
      "ws-unique-a",
      "ws-unique-b",
    ]);

    expect(merged.lanes.running.cards.map((c) => c.id)).toEqual([
      "host-b::agent-shared",
      "host-b::child-shared",
      "host-a::agent-shared",
      "host-a::child-shared",
      "parent-unique",
    ]);

    expect(stripHostScopePrefix("host-a::agent-shared", "host-a")).toBe("agent-shared");
    expect(stripHostScopePrefix("host-a::agent-shared", "host-b")).toBe("host-a::agent-shared");

    const mergedAgain = mergeTaskSnapshots(entries, options);
    expect(mergedAgain.byId.get("host-a::child-shared")).toBe(stampedChildA);
    expect(mergedAgain.byId.get("agent-unique-b")).toBe(stampedUniqueB);
  });

  it("merges sidebar counts, disambiguates colliding hidden/question cards, and sorts questions by attentionAt", () => {
    const qOld = makeCard({
      id: "q-shared",
      lane: "needs_input",
      status: "needs_input",
      timing: { ...makeCard().timing, attentionAt: "2026-10-20T11:40:00Z" },
    });
    const qNew = makeCard({
      id: "q-shared",
      lane: "needs_input",
      status: "needs_input",
      timing: { ...makeCard().timing, attentionAt: "2026-10-20T11:55:00Z" },
    });
    const hiddenB = makeCard({ id: "hidden-b", lane: "running", status: "running" });

    const countA: SidebarCounts = { needsInput: 1, running: 2, review: 1, ready: false, hidden: [], questions: [qNew] };
    const countB: SidebarCounts = { needsInput: 2, running: 1, review: 0, ready: true, hidden: [hiddenB], questions: [qOld] };

    const merged = mergeSidebarCounts([
      { hostId: "host-a", hostLabel: "MacBook Pro", counts: countA },
      { hostId: "host-b", hostLabel: "Mac mini", counts: countB },
    ]);

    expect(merged.needsInput).toBe(3);
    expect(merged.running).toBe(3);
    expect(merged.review).toBe(1);
    expect(merged.ready).toBe(true);
    expect(merged.hidden?.map((c) => [c.id, c.hostLabel])).toEqual([["hidden-b", "Mac mini"]]);
    expect(merged.questions?.map((c) => [c.id, c.hostId])).toEqual([
      ["host-b::q-shared", "host-b"],
      ["host-a::q-shared", "host-a"],
    ]);
  });
});

describe("HostRpcBridge, useOnlineHosts, availability, actions, & pluginless graceful degradation", () => {
  it("registers and removes HostRpcBridge entries and cleans up via setLocalBridgeClient(null)", () => {
    const fakeClient = { rpc: vi.fn(async () => ({})) } as unknown as PluginClientContext;
    setLocalBridgeClient(fakeClient);
    expect(hasHostBridge("host-a")).toBe(false);
    ensureLocalHostBridge("host-a");
    expect(hasHostBridge("host-a")).toBe(true);
    expect(getHostBridge("host-a")?.hostId).toBe("host-a");

    const remoteRpc = vi.fn(async () => ({ ok: true }));
    const unregisterRemote = registerHostBridge(
      "host-b",
      createHostRpcBridge({ rpc: remoteRpc } as unknown as PluginClientContext, "host-b"),
    );
    expect(hasHostBridge("host-b")).toBe(true);
    void getHostBridge("host-b")?.stop({ agentIds: ["ag-1"] });
    expect(remoteRpc).toHaveBeenCalledTimes(1);

    unregisterRemote();
    expect(hasHostBridge("host-b")).toBe(false);
    setLocalBridgeClient(null);
    expect(hasHostBridge("host-a")).toBe(false);
  });

  it("discovers primary/online/offline hosts and resolves API cleanly with fallback", () => {
    const clientA = { id: "api-a" } as unknown as PaseoApi;
    const clientB = { id: "api-b" } as unknown as PaseoApi;
    runtime.paseo = clientA;
    runtime.clients.set("host-b", clientB);
    runtime.hosts = [
      { serverId: "host-a", label: "MacBook Pro", status: "online" },
      { serverId: "host-b", label: "Mac mini", status: "online" },
      { serverId: "host-c", label: "Office iMac", status: "offline" },
    ];

    let state!: OnlineHostsState;
    function Probe() {
      state = useOnlineHosts({ id: "host-a", label: "Local" }, clientA);
      return null;
    }
    act(() => {
      renderer = TestRenderer.create(React.createElement(Probe));
    });

    expect(state.primary).toMatchObject({ serverId: "host-a", label: "MacBook Pro", status: "online", isPrimary: true, api: clientA });
    expect(state.others).toHaveLength(1);
    expect(state.others[0]).toMatchObject({ serverId: "host-b", label: "Mac mini", api: clientB });
    expect(state.all.map((h) => h.serverId)).toEqual(["host-a", "host-b", "host-c"]);
    expect(resolveHostApi("host-b", "host-a", clientA)).toBe(clientB);
    expect(resolveHostApi("host-c", "host-a", clientA)).toBe(clientA);
  });

  it("routes availability per host and leaves pluginless remote hosts issue-free without host_unavailable", async () => {
    const remoteAvailability = vi.fn(async ({ agentIds }: { agentIds: string[] }) => ({
      entries: agentIds.map((agentId) => ({
        agentId,
        availability: { issue: { code: "agent_missing" as const, detail: null }, blocked: {} },
      })),
    }));
    const unregisterRemote = registerHostBridge("host-b", {
      ...createHostRpcBridge({ rpc: vi.fn() } as unknown as PluginClientContext, "host-b"),
      availability: remoteAvailability,
    });

    const primaryAvailability = vi.fn(async ({ agentIds }: { agentIds: string[] }) => ({
      entries: agentIds.map((agentId) => ({
        agentId,
        availability: { issue: null, blocked: {} },
      })),
    }));
    runtime.rpcHandlers.set("tasks.availability", (input) => primaryAvailability(input as { agentIds: string[] }));

    const cardA = makeCard({ id: "agent-a", hostId: "host-a", hostLabel: "MacBook Pro" });
    const cardB = makeCard({ id: "host-b::agent-shared", agentId: "agent-shared", hostId: "host-b", hostLabel: "Mac mini" });
    const cardC = makeCard({ id: "agent-pluginless", agentId: "agent-pluginless", hostId: "host-c", hostLabel: "Linux Box" });
    const snap = makeSnapshot({ running: [cardA, cardB, cardC] });
    const handle: TasksHandle = {
      ...snap,
      refresh: vi.fn(async () => "done" as const),
      loadMoreDone: vi.fn(),
      resolveParent: vi.fn(),
      refreshParent: vi.fn(async () => null),
      refreshReads: vi.fn(),
      refreshUnreads: vi.fn(),
      requestProjectIcon: vi.fn(),
    };

    let observed!: TasksHandle;
    function Probe() {
      observed = useTaskAvailability(handle, true, "host-a").tasks;
      return null;
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Probe));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(primaryAvailability).toHaveBeenCalledWith({ agentIds: ["agent-a"] });
    expect(remoteAvailability).toHaveBeenCalledWith({ agentIds: ["agent-shared"] });
    expect(observed.byId.get("agent-a")?.availability).toBeUndefined();
    expect(observed.byId.get("host-b::agent-shared")?.availability?.issue?.code).toBe("agent_missing");
    expect(observed.byId.get("agent-pluginless")?.availability).toBeUndefined();
    unregisterRemote();
  });

  it("disables plugin-RPC actions on pluginless remote hosts while routing bridged RPCs and SDK actions with rawAgentId", async () => {
    const primaryFake = createFakePaseo({ agents: [makeAgent({ id: "ag-local" })] });
    const remoteFake = createFakePaseo({ agents: [makeAgent({ id: "ag-raw" })] });
    const primaryClient = primaryFake.paseo;
    const remoteClient = remoteFake.paseo;
    const remoteRespond = vi.fn(async () => {});
    const remoteArchive = vi.fn(async () => {});
    const patchedRemote = {
      ...remoteClient,
      agents: {
        ...remoteClient.agents,
        ref: (id: string) => {
          const base = remoteClient.agents.ref(id);
          return { ...base, archive: remoteArchive, respondToPermission: remoteRespond };
        },
      },
    } as unknown as PaseoApi;

    const remoteRpc = vi.fn(async (contract: { name: string }) => {
      if (contract.name === "tasks.capabilities") return { stop: true, read: true, hostId: "host-b" };
      if (contract.name === "tasks.stopped") return { entries: [] };
      return { ok: true };
    });
    registerHostBridge("host-b", createHostRpcBridge({ rpc: remoteRpc } as unknown as PluginClientContext, "host-b"));

    const cardLocal = makeCard({ id: "ag-local", hostId: "host-a", hostLabel: "MacBook Pro" });
    const cardBridged = makeCard({ id: "host-b::ag-raw", agentId: "ag-raw", hostId: "host-b", hostLabel: "Mac mini", readable: true, archived: "agent" });
    const cardPluginless = makeCard({ id: "ag-raw", agentId: "ag-raw", hostId: "host-c", hostLabel: "Linux Box", readable: true, archived: "agent" });
    const byId = new Map<string, TaskCard>([
      [cardLocal.id, cardLocal],
      [cardBridged.id, cardBridged],
      [cardPluginless.id, cardPluginless],
    ]);

    const hostsState: OnlineHostsState = {
      primary: { serverId: "host-a", label: "MacBook Pro", status: "online", isPrimary: true, api: primaryClient },
      others: [
        { serverId: "host-b", label: "Mac mini", status: "online", isPrimary: false, api: patchedRemote },
        { serverId: "host-c", label: "Linux Box", status: "online", isPrimary: false, api: patchedRemote },
      ],
      online: [
        { serverId: "host-a", label: "MacBook Pro", status: "online", isPrimary: true, api: primaryClient },
        { serverId: "host-b", label: "Mac mini", status: "online", isPrimary: false, api: patchedRemote },
        { serverId: "host-c", label: "Linux Box", status: "online", isPrimary: false, api: patchedRemote },
      ],
      all: [],
    };

    let stopCtrl!: StopControl;
    let readCtrl!: ReadControl;
    let unreadCtrl!: UnreadControl;
    let unarchiveCtrl!: UnarchiveControl;
    let archiveCtrl!: ArchiveControl;
    let titleCtrl!: TitleUpdateControl;

    function Probe() {
      stopCtrl = useStopControl({ cardById: (id) => byId.get(id), hosts: hostsState, primaryHostId: "host-a" });
      readCtrl = useReadControl({ isReadable: () => true, hosts: hostsState, primaryHostId: "host-a" });
      unreadCtrl = useUnreadControl({ primaryHostId: "host-a" });
      unarchiveCtrl = useUnarchiveControl({
        available: true,
        primaryAvailable: true,
        verify: async () => false,
        hosts: hostsState,
        primaryHostId: "host-a",
        cardById: (id) => byId.get(id),
      });
      archiveCtrl = useArchiveControl({
        paseo: primaryClient,
        cardById: (id) => byId.get(id),
        apiForCard: (card) => (card.hostId === "host-a" ? primaryClient : patchedRemote),
      });
      titleCtrl = useTitleUpdateControl(primaryClient, "apply", {
        primaryHostId: "host-a",
        cardById: (id) => byId.get(id),
        apiForCard: (card) => (card.hostId === "host-a" ? primaryClient : patchedRemote),
      });
      return null;
    }

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Probe));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(stopCtrl.canStop?.(cardLocal)).toBe(true);
    expect(stopCtrl.canStop?.(cardBridged)).toBe(true);
    expect(readCtrl.canRead?.(cardLocal)).toBe(true);
    expect(readCtrl.canRead?.(cardBridged)).toBe(true);
    expect(unreadCtrl.canUnread?.(cardLocal)).toBe(true);
    expect(unreadCtrl.canUnread?.(cardBridged)).toBe(true);
    expect(unarchiveCtrl.canUnarchive?.(cardLocal)).toBe(true);
    expect(unarchiveCtrl.canUnarchive?.(cardBridged)).toBe(true);
    expect(titleCtrl.canUpdate?.(cardLocal)).toBe(true);
    expect(titleCtrl.canUpdate?.(cardBridged)).toBe(true);

    expect(stopCtrl.canStop?.(cardPluginless)).toBe(false);
    expect(readCtrl.canRead?.(cardPluginless)).toBe(false);
    expect(unreadCtrl.canUnread?.(cardPluginless)).toBe(false);
    expect(unarchiveCtrl.canUnarchive?.(cardPluginless)).toBe(false);
    expect(titleCtrl.canUpdate?.(cardPluginless)).toBe(false);

    await act(async () => {
      archiveCtrl.press(cardPluginless.id);
      await respondToPermission(
        patchedRemote,
        rawAgentId(cardBridged),
        { key: "allow", label: "Allow", kind: "respond", variant: "primary", action: { id: null, behavior: "allow" } },
        "req-1",
      );
    });
    expect(remoteArchive).toHaveBeenCalledTimes(1);
    expect(remoteRespond).toHaveBeenCalledWith({ requestId: "req-1", response: { behavior: "allow" } });
  });
});

describe("Host pill on cards & Details sidebar", () => {
  it("renders pill-host after pill-model/pill-thinking with truncation and copy, and keeps pill-folder opt-in", async () => {
    const longHost = "Very-Long-MacBook-Pro-Workstation-Name-That-Should-Ellipsize.local";
    const card = makeCard({
      hostId: "host-b",
      hostLabel: longHost,
      thinkingLabel: "High",
      location: { ...makeCard().location, branch: "feat/test", folder: "/tmp/proj", folderName: "proj" },
    });

    const layout = cardLayout(card, { ...CARD_PRESETS.standard.fields, labelLimit: "2" }, false);
    expect(layout.host).toBe(true);
    expect(layout.folder).toBe(false);

    const noopReveal = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(TaskCardView, {
          card,
          theme,
          hostId: "host-a",
          language: "en",
          fields: { ...CARD_PRESETS.standard.fields, labelLimit: "2" },
          compact: false,
          permissionButtons: [],
          stopPhase: "idle",
          focused: false,
          highlighted: false,
          onReveal: noopReveal,
          onSelect: vi.fn(),
        }),
      );
    });

    const rowChildrenIds = renderer!.root
      .findAll((node) => typeof node.type === "string" && typeof node.props.testID === "string" && node.props.testID.startsWith("pill-"))
      .map((node) => node.props.testID);
    expect(rowChildrenIds.indexOf("pill-host")).toBeGreaterThan(rowChildrenIds.indexOf("pill-model"));
    expect(rowChildrenIds).not.toContain("pill-folder");

    const hostPill = renderer!.root.find((node) => typeof node.type === "string" && node.props.testID === "pill-host");
    const hostIcon = hostPill.find((node) => (node.type as unknown) === "Icon");
    expect(hostIcon.props.name).toBe("Server");
    const hostStyle = StyleSheet.flatten(hostPill.props.style);
    expect(hostStyle.maxWidth).toBe(128);
    expect(hostStyle.overflow).toBe("hidden");
    const hostText = hostPill.find((node) => (node.type as unknown) === "Text");
    expect(hostText.props.numberOfLines).toBe(1);
    expect(hostText.props.ellipsizeMode).toBe("tail");
    expect(textOf(hostText)).toBe(longHost);

    await act(async () => {
      hostPill.props.onPress();
    });
    expect(runtime.clipboard.copyText).toHaveBeenCalledWith(longHost);
    expect(runtime.hostToast.show).toHaveBeenCalledWith("Copied host name");

    await act(async () => {
      renderer!.update(
        React.createElement(TaskCardView, {
          card,
          theme,
          hostId: "host-a",
          language: "en",
          fields: { ...CARD_PRESETS.standard.fields, folder: true, labelLimit: "2" },
          compact: true,
          permissionButtons: [],
          stopPhase: "idle",
          focused: false,
          highlighted: false,
          onReveal: noopReveal,
          onSelect: vi.fn(),
        }),
      );
    });
    const compactHostPill = renderer!.root.find((node) => typeof node.type === "string" && node.props.testID === "pill-host");
    expect(StyleSheet.flatten(compactHostPill.props.style).maxWidth).toBe(140);

    await act(async () => {
      renderer!.update(
        React.createElement(TaskCardView, {
          card,
          theme,
          hostId: "host-a",
          language: "en",
          fields: { ...CARD_PRESETS.standard.fields, folder: true, labelLimit: "2" },
          compact: false,
          permissionButtons: [],
          stopPhase: "idle",
          focused: false,
          highlighted: false,
          onReveal: noopReveal,
          onSelect: vi.fn(),
        }),
      );
    });
    expect(renderer!.root.findByProps({ testID: "pill-folder" })).toBeDefined();
  });

  it("renders detail-host in TaskDetailCards Properties and disables local folder reveal on remote hosts", async () => {
    (globalThis as { __rnMockOS?: string }).__rnMockOS = "web";
    runtime.hover = true;
    const remoteCard = makeCard({ id: "ag-remote", hostId: "host-b", hostLabel: "Mac mini" });
    const localCard = makeCard({ id: "ag-local", hostId: "host-a", hostLabel: "MacBook Pro" });
    const clock = { subscribe: () => () => {}, now: () => Date.parse("2026-10-20T12:00:00Z") };

    const makeHoverNode = () => {
      const listeners = new Map<string, (event?: unknown) => void>();
      return {
        node: {
          ownerDocument: {
            defaultView: { addEventListener: () => {}, removeEventListener: () => {} },
            addEventListener: () => {},
            removeEventListener: () => {},
            elementFromPoint: () => null,
          },
          contains: () => true,
          addEventListener: (event: string, fn: (event?: unknown) => void) => listeners.set(event, fn),
          removeEventListener: (event: string) => listeners.delete(event),
        },
        trigger: (event: string, payload?: unknown) => listeners.get(event)?.(payload),
      };
    };
    const cwdListeners = makeHoverNode();
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(TaskDetailCards, {
          card: remoteCard,
          boardHostId: "host-a",
          language: "en",
          strings: BOARD_STRINGS.en.sidebar,
          theme,
          touch: false,
          clock,
          onClose: vi.fn(),
        }),
        { createNodeMock: (element) => ((element.props as { testID?: string }).testID === "detail-cwd" ? cwdListeners.node : null) },
      );
    });

    const hostRow = renderer!.root.findByProps({ testID: "detail-host" });
    expect(textOf(hostRow)).toContain("Mac mini");
    const remoteCwdRow = renderer!.root.find((node) => typeof node.type === "string" && node.props.testID === "detail-cwd");
    act(() => cwdListeners.trigger("pointerenter", { pointerType: "mouse", clientX: 10, clientY: 10 }));
    const remoteOpenIcons = remoteCwdRow.findAll((node) => (node.type as unknown) === "Icon" && node.props.name === "FolderOpen");
    expect(remoteOpenIcons).toHaveLength(0);

    await act(async () => {
      renderer!.update(
        React.createElement(TaskDetailCards, {
          card: localCard,
          boardHostId: "host-a",
          language: "en",
          strings: BOARD_STRINGS.en.sidebar,
          theme,
          touch: false,
          clock,
          onClose: vi.fn(),
        }),
      );
    });
    const localCwdRow = renderer!.root.find((node) => typeof node.type === "string" && node.props.testID === "detail-cwd");
    act(() => cwdListeners.trigger("pointerenter", { pointerType: "mouse", clientX: 10, clientY: 10 }));
    const localOpenIcons = localCwdRow.findAll((node) => (node.type as unknown) === "Icon" && node.props.name === "FolderOpen");
    expect(localOpenIcons).toHaveLength(1);
  });
});

describe("Host filter UI & Settings migration", () => {
  it("hides Host filter affordances on single host and shows + toggles them on multi-host", async () => {
    const c1 = makeCard({ id: "a-1", hostId: "host-a", hostLabel: "MacBook Pro", lane: "running", status: "running" });
    const c2 = makeCard({ id: "a-2", hostId: "host-b", hostLabel: "Mac mini", lane: "done", status: "done", stoppable: false });
    const singleSnap = makeSnapshot({ running: [c1] }, [{ id: "ws-1", name: "main", projectId: "prj-1", projectName: "Repo", hostId: "host-a", hostLabel: "MacBook Pro" }]);
    const singleTasks: TasksHandle = {
      ...singleSnap,
      hosts: [{ id: "host-a", label: "MacBook Pro" }],
      refresh: vi.fn(async () => "done" as const),
      loadMoreDone: vi.fn(),
      resolveParent: vi.fn(),
      refreshParent: vi.fn(async () => null),
      refreshReads: vi.fn(),
      refreshUnreads: vi.fn(),
      requestProjectIcon: vi.fn(),
    };
    const multiBoard = makeMockBoard();
    const singleBoard = makeMockBoard({ tasks: singleTasks, lanes: singleTasks.lanes });
    const defaults = { hideSubtasks: false, doneWindow: "7d" as const };

    const singleOpts = buildFilterOptions(singleTasks, EMPTY_PARAMS);
    const multiOpts = buildFilterOptions(multiBoard.tasks, { ...EMPTY_PARAMS, hostIds: ["host-b"] });
    expect(cardFilterState(EMPTY_PARAMS, c1, singleTasks.workspaces, singleTasks.hosts).host).toBeNull();
    expect(cardFilterState({ ...EMPTY_PARAMS, hostIds: ["host-b"] }, c2, multiBoard.tasks.workspaces, multiBoard.tasks.hosts).host).toBe(true);

    const toggled = filterToCard(EMPTY_PARAMS, c2, multiBoard.tasks.workspaces, "host");
    expect(toggled.hostIds).toEqual(["host-b"]);
    const filteredLanes = filterLanes(multiBoard.lanes, { ...EMPTY_FILTERS, hostIds: ["host-b"] });
    expect(filteredLanes.running.cards).toHaveLength(0);
    expect(filteredLanes.done.cards.map((c) => c.id)).toEqual(["a-2"]);

    const chips = activeChips(toggled, defaults, multiOpts, BOARD_STRINGS.en);
    expect(chips.some((chip) => chip.group === "host" && chip.value === "Mac mini")).toBe(true);
    const grouped = groupChips(
      activeChips({ ...EMPTY_PARAMS, hostIds: ["host-a", "host-b"] }, defaults, multiOpts, BOARD_STRINGS.en),
      BOARD_STRINGS.en,
    );
    expect(grouped.some((entry) => "chips" in entry && entry.kind === "host")).toBe(true);
    expect(shownFilterOptions(multiOpts, false).hosts?.map((h) => h.id)).toEqual(["host-a", "host-b"]);

    // 1. CardContextMenu: Host row hidden when state.host is null, present when multi-host.
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(CardContextMenu, {
          point: null,
          card: c1,
          boardHostId: "host-a",
          theme,
          strings: cardStrings("en"),
          actions: {
            children: 0,
            filters: {
              state: cardFilterState(EMPTY_PARAMS, c1, singleTasks.workspaces, singleTasks.hosts),
              select: vi.fn(),
            },
          },
          onClose: vi.fn(),
        }),
      );
    });
    expect(textOf(renderer!.root)).not.toContain(cardStrings("en").filterHost);

    await act(async () => {
      renderer!.update(
        React.createElement(CardContextMenu, {
          point: null,
          card: c2,
          boardHostId: "host-a",
          theme,
          strings: cardStrings("en"),
          actions: {
            children: 0,
            filters: {
              state: cardFilterState(EMPTY_PARAMS, c2, multiBoard.tasks.workspaces, multiBoard.tasks.hosts),
              select: vi.fn(),
            },
          },
          onClose: vi.fn(),
        }),
      );
    });
    expect(textOf(renderer!.root)).toContain(cardStrings("en").filterHost);

    // 2. DesktopFilterBar: Host button hidden on 1 host, visible on 2 hosts.
    await act(async () => {
      renderer!.update(
        React.createElement(DesktopFilterBar, {
          board: singleBoard,
          theme,
          options: singleOpts,
          menu: null,
          setMenu: vi.fn(),
          onMore: vi.fn(),
        }),
      );
    });
    expect(renderer!.root.findAll((node) => (node.type as unknown) === "Icon" && node.props.name === "Server")).toHaveLength(0);

    await act(async () => {
      renderer!.update(
        React.createElement(DesktopFilterBar, {
          board: multiBoard,
          theme,
          options: multiOpts,
          menu: null,
          setMenu: vi.fn(),
          onMore: vi.fn(),
        }),
      );
    });
    expect(renderer!.root.findAll((node) => (node.type as unknown) === "Icon" && node.props.name === "Server")).toHaveLength(1);

    // 3. FilterSheetBody: filter-sheet-hosts hidden on 1 host, visible above agents on 2 hosts.
    await act(async () => {
      renderer!.update(
        React.createElement(FilterSheetBody, {
          board: singleBoard,
          theme,
          options: singleOpts,
          onDone: vi.fn(),
        }),
      );
    });
    expect(renderer!.root.findAll((node) => node.props.testID === "filter-sheet-hosts")).toHaveLength(0);

    await act(async () => {
      renderer!.update(
        React.createElement(FilterSheetBody, {
          board: multiBoard,
          theme,
          options: multiOpts,
          onDone: vi.fn(),
        }),
      );
    });
    expect(renderer!.root.findAll((node) => node.props.testID === "filter-sheet-hosts").length).toBeGreaterThan(0);
    const scroller = renderer!.root.findByProps({ testID: "filter-sheet-scroll" });
    expect(scroller.props.stickyHeaderIndices).toEqual([1, 3, 5]);

    // 4. DetailsSidebar GroupCard: Host tab hidden on 1 host, visible on 2 hosts.
    const dispatch = vi.fn();
    await act(async () => {
      renderer!.update(
        React.createElement(DetailsSidebar, {
          board: singleBoard,
          selection: { id: null, back: [], tab: "info" },
          dispatch,
          onLane: vi.fn(),
          onReveal: vi.fn(),
          touch: false,
          theme,
        }),
      );
    });
    expect(renderer!.root.findAll((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityRole === "tab" && node.props.accessibilityLabel === "Host")).toHaveLength(0);

    await act(async () => {
      renderer!.update(
        React.createElement(DetailsSidebar, {
          board: multiBoard,
          selection: { id: null, back: [], tab: "info" },
          dispatch,
          onLane: vi.fn(),
          onReveal: vi.fn(),
          touch: false,
          theme,
        }),
      );
    });
    expect(renderer!.root.findAll((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityRole === "tab" && node.props.accessibilityLabel === "Host")).toHaveLength(1);
  });

  it("migrates v1/v2 settings to v3 cleanly and exposes the Host card toggle in Settings", async () => {
    expect(CARD_FIELDS).toContain("host");
    const v1Standard = TASKS_SETTINGS.migrate!({ density: "standard", card: { model: true, folder: true } }, 1) as Record<string, unknown>;
    expect((v1Standard.card as Record<string, unknown>).host).toBe(true);
    expect((v1Standard.card as Record<string, unknown>).folder).toBe(false);
    expect((v1Standard.card as Record<string, unknown>).plan).toBe(true);

    const v2Minimal = TASKS_SETTINGS.migrate!({ density: "minimal", card: { model: true, folder: false } }, 2) as Record<string, unknown>;
    expect((v2Minimal.card as Record<string, unknown>).host).toBe(false);

    const v2Full = TASKS_SETTINGS.migrate!({ density: "full", card: { model: true, folder: true } }, 2) as Record<string, unknown>;
    expect((v2Full.card as Record<string, unknown>).host).toBe(true);
    expect((v2Full.card as Record<string, unknown>).folder).toBe(true);

    const v2Custom = TASKS_SETTINGS.migrate!({ density: "custom", card: { model: true, folder: true } }, 2) as Record<string, unknown>;
    expect((v2Custom.card as Record<string, unknown>).host).toBe(true);
    expect((v2Custom.card as Record<string, unknown>).folder).toBe(true);

    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(TasksSettingsPanel, {
          look: { compact: false, tokens: settingsTokens, t: SETTINGS_STRINGS.en },
          theme,
          side: false,
          hostId: "host-a",
        }),
      );
    });
    expect(textOf(renderer!.root)).toContain("Host");
  });
});

describe("Cross-host navigation & unified open requests", () => {
  it("opens remote cards with serverId and primary host cards without serverId, plus preserves open targets", async () => {
    vi.spyOn(todoSummary, "useTodoSummary").mockReturnValue(null);
    (globalThis as { __rnMockOS?: string }).__rnMockOS = "web";
    const nowIso = new Date().toISOString();
    const fakeA = createFakePaseo({ agents: [makeAgent({ id: "agent-a", title: "Local task", workspaceId: "ws-a", status: "running", updatedAt: nowIso })], workspaces: [makeWorkspace({ id: "ws-a", name: "local-ws" })] });
    const fakeB = createFakePaseo({ agents: [makeAgent({ id: "agent-b", title: "Remote task", workspaceId: "ws-b", status: "running", updatedAt: nowIso })], workspaces: [makeWorkspace({ id: "ws-b", name: "remote-ws" })] });
    runtime.paseo = fakeA.paseo;
    runtime.clients.set("host-b", fakeB.paseo);
    runtime.hosts = [
      { serverId: "host-a", label: "MacBook Pro", status: "online" },
      { serverId: "host-b", label: "Mac mini", status: "online" },
    ];

    const openAgent = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(TasksBoardScreen, {
          theme,
          host: { id: "host-a", label: "MacBook Pro" },
          layout: { compact: false, platform: "web" },
          navigation: { openAgent, openWorkspace: vi.fn() },
          params: {},
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    const laidOut = new Set<unknown>();
    for (let pass = 0; pass < 6; pass += 1) {
      const views = renderer!.root.findAll(
        (node) => (node.type as unknown) === "View" && typeof node.props.onLayout === "function" && !laidOut.has(node.props.onLayout),
      );
      if (views.length === 0) break;
      await act(async () => {
        for (const view of views) {
          laidOut.add(view.props.onLayout);
          view.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 1600, height: 800 } } });
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
    }

    const boardCards = renderer!.root.findAllByType(TaskCardView);
    const localCard = boardCards.find((node) => node.props.card.id === "agent-a")!;
    const remoteCard = boardCards.find((node) => node.props.card.id === "agent-b")!;
    expect(localCard).toBeDefined();
    expect(remoteCard).toBeDefined();

    act(() => localCard.props.onOpen?.("agent-a"));
    expect(openAgent).toHaveBeenLastCalledWith({ agentId: "agent-a" });

    act(() => remoteCard.props.onOpen?.("agent-b"));
    expect(openAgent).toHaveBeenLastCalledWith({ agentId: "agent-b", serverId: "host-b" });

    const token = requestBoardOpen(UNIFIED_SESSION_KEY, "host-b::agent-shared", "host-b");
    expect(consumeBoardOpenTarget(UNIFIED_SESSION_KEY, token)).toEqual({ agentId: "host-b::agent-shared", serverId: "host-b" });

    const fakePluginClient = {
      paseo: { hosts: { list: vi.fn(async () => ({ self: { serverId: "host-a" } })) } },
      rpc: vi.fn(async () => ({ status: "ready", values: DEFAULT_TASKS_SETTINGS })),
      openScreen: vi.fn(),
      openSettings: vi.fn(),
      addSidebarHeaderItem: vi.fn(() => () => {}),
      addCommandCenterItem: vi.fn(() => () => {}),
      addScreen: vi.fn(() => () => {}),
    } as unknown as PluginClientContext;
    const stop = contributeTasks(fakePluginClient);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hasHostBridge("host-a")).toBe(true);
    stop();
    expect(hasHostBridge("host-a")).toBe(false);
  });
});
