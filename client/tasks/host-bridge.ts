import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { conversationSearchRpc, type ConversationSearchInput, type ConversationSearchPage } from "../../shared/conversation-search";
import { revealPathRpc } from "../../shared/file-rpc";
import { tasksAvailabilityRpc } from "../../shared/task-availability";
import {
  tasksCapabilitiesRpc,
  tasksDismissErrorRpc,
  tasksErrorDismissalsRpc,
  tasksLabelsRpc,
  tasksParentOriginsRpc,
  tasksProjectIconsRpc,
  tasksReadRpc,
  tasksReadsRpc,
  tasksRenameRpc,
  tasksSessionTokensRpc,
  tasksStopRpc,
  tasksStoppedRpc,
  tasksSubagentTimelineRpc,
  tasksSubagentsRpc,
  tasksUnarchiveRpc,
  tasksUnreadClearRpc,
  tasksUnreadRpc,
  tasksUnreadsRpc,
} from "../../shared/tasks-rpc";
import { titleUndoRpc, titleUpdateRpc } from "../../shared/title-generation";
import { lastTurnsRpc } from "../../shared/turn-usage-rpc";

/**
 * Shared cross-host plugin RPC registry stored on globalThis so every
 * installed bundle evaluation on the client can route Tasks RPCs to the
 * owning host's plugin server.
 */
const BRIDGE_KEY = "__betterPaseoTasksHostBridgeV1";

export interface HostRpcBridge {
  readonly version: 1;
  readonly hostId: string;
  capabilities(): Promise<RpcOutput<typeof tasksCapabilitiesRpc>>;
  availability(input: RpcInput<typeof tasksAvailabilityRpc>): Promise<RpcOutput<typeof tasksAvailabilityRpc>>;
  stop(input: RpcInput<typeof tasksStopRpc>): Promise<RpcOutput<typeof tasksStopRpc>>;
  stopped(): Promise<RpcOutput<typeof tasksStoppedRpc>>;
  read(input: RpcInput<typeof tasksReadRpc>): Promise<RpcOutput<typeof tasksReadRpc>>;
  reads(): Promise<RpcOutput<typeof tasksReadsRpc>>;
  unread(input: RpcInput<typeof tasksUnreadRpc>): Promise<RpcOutput<typeof tasksUnreadRpc>>;
  unreadClear(input: RpcInput<typeof tasksUnreadClearRpc>): Promise<RpcOutput<typeof tasksUnreadClearRpc>>;
  unreads(): Promise<RpcOutput<typeof tasksUnreadsRpc>>;
  unarchive(input: RpcInput<typeof tasksUnarchiveRpc>): Promise<RpcOutput<typeof tasksUnarchiveRpc>>;
  rename(input: RpcInput<typeof tasksRenameRpc>): Promise<RpcOutput<typeof tasksRenameRpc>>;
  lastTurns(input: RpcInput<typeof lastTurnsRpc>): Promise<RpcOutput<typeof lastTurnsRpc>>;
  subagents(input: RpcInput<typeof tasksSubagentsRpc>): Promise<RpcOutput<typeof tasksSubagentsRpc>>;
  subagentTimeline(input: RpcInput<typeof tasksSubagentTimelineRpc>): Promise<RpcOutput<typeof tasksSubagentTimelineRpc>>;
  parentOrigins(input: RpcInput<typeof tasksParentOriginsRpc>): Promise<RpcOutput<typeof tasksParentOriginsRpc>>;
  labels(): Promise<RpcOutput<typeof tasksLabelsRpc>>;
  projectIcons(input: RpcInput<typeof tasksProjectIconsRpc>): Promise<RpcOutput<typeof tasksProjectIconsRpc>>;
  sessionTokens(input: RpcInput<typeof tasksSessionTokensRpc>): Promise<RpcOutput<typeof tasksSessionTokensRpc>>;
  conversationSearch(input: ConversationSearchInput): Promise<ConversationSearchPage>;
  errorDismissals(): Promise<RpcOutput<typeof tasksErrorDismissalsRpc>>;
  dismissError(input: RpcInput<typeof tasksDismissErrorRpc>): Promise<RpcOutput<typeof tasksDismissErrorRpc>>;
  titleUpdate(input: RpcInput<typeof titleUpdateRpc>): Promise<RpcOutput<typeof titleUpdateRpc>>;
  titleUndo(input: RpcInput<typeof titleUndoRpc>): Promise<RpcOutput<typeof titleUndoRpc>>;
  revealPath(input: RpcInput<typeof revealPathRpc>): Promise<RpcOutput<typeof revealPathRpc>>;
}

interface BridgeRegistry {
  entries: Map<string, HostRpcBridge>;
  listeners: Set<() => void>;
}

function registry(): BridgeRegistry {
  const holder = globalThis as Record<string, unknown>;
  const existing = holder[BRIDGE_KEY] as Partial<BridgeRegistry> | undefined;
  if (existing?.entries instanceof Map && existing?.listeners instanceof Set) {
    return existing as BridgeRegistry;
  }
  const created: BridgeRegistry = {
    entries: new Map<string, HostRpcBridge>(),
    listeners: new Set<() => void>(),
  };
  holder[BRIDGE_KEY] = created;
  return created;
}

function notify(): void {
  for (const listener of [...registry().listeners]) listener();
}

export function createHostRpcBridge(client: PluginClientContext, hostId: string): HostRpcBridge {
  return {
    version: 1,
    hostId,
    capabilities: () => client.rpc(tasksCapabilitiesRpc, {}),
    availability: (input) => client.rpc(tasksAvailabilityRpc, input),
    stop: (input) => client.rpc(tasksStopRpc, input),
    stopped: () => client.rpc(tasksStoppedRpc, {}),
    read: (input) => client.rpc(tasksReadRpc, input),
    reads: () => client.rpc(tasksReadsRpc, {}),
    unread: (input) => client.rpc(tasksUnreadRpc, input),
    unreadClear: (input) => client.rpc(tasksUnreadClearRpc, input),
    unreads: () => client.rpc(tasksUnreadsRpc, {}),
    unarchive: (input) => client.rpc(tasksUnarchiveRpc, input),
    rename: (input) => client.rpc(tasksRenameRpc, input),
    lastTurns: (input) => client.rpc(lastTurnsRpc, input),
    subagents: (input) => client.rpc(tasksSubagentsRpc, input),
    subagentTimeline: (input) => client.rpc(tasksSubagentTimelineRpc, input),
    parentOrigins: (input) => client.rpc(tasksParentOriginsRpc, input),
    labels: () => client.rpc(tasksLabelsRpc, {}),
    projectIcons: (input) => client.rpc(tasksProjectIconsRpc, input),
    sessionTokens: (input) => client.rpc(tasksSessionTokensRpc, input),
    conversationSearch: (input) => client.rpc(conversationSearchRpc, input),
    errorDismissals: () => client.rpc(tasksErrorDismissalsRpc, {}),
    dismissError: (input) => client.rpc(tasksDismissErrorRpc, input),
    titleUpdate: (input) => client.rpc(titleUpdateRpc, input),
    titleUndo: (input) => client.rpc(titleUndoRpc, input),
    revealPath: (input) => client.rpc(revealPathRpc, input),
  };
}

export function registerHostBridge(hostId: string, bridge: HostRpcBridge): () => void {
  const store = registry();
  store.entries.set(hostId, bridge);
  notify();
  return () => {
    if (store.entries.get(hostId) === bridge) {
      store.entries.delete(hostId);
      notify();
    }
  };
}

export function getHostBridge(hostId: string | null | undefined): HostRpcBridge | null {
  if (!hostId) return null;
  const entry = registry().entries.get(hostId);
  return entry?.version === 1 ? entry : null;
}

export function hasHostBridge(hostId: string | null | undefined): boolean {
  return getHostBridge(hostId) !== null;
}

export function subscribeHostBridge(listener: () => void): () => void {
  const store = registry();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

let bridgeClient: PluginClientContext | null = null;
let ownHostId: string | null = null;
let unregisterOwn: (() => void) | null = null;

export function setLocalBridgeClient(next: PluginClientContext | null): void {
  if (bridgeClient === next) return;
  unregisterOwn?.();
  unregisterOwn = null;
  ownHostId = null;
  bridgeClient = next;
}

export function ensureLocalHostBridge(hostId: string | null | undefined): void {
  if (!hostId || !bridgeClient) return;
  if (ownHostId === hostId && unregisterOwn) return;
  unregisterOwn?.();
  ownHostId = hostId;
  unregisterOwn = registerHostBridge(hostId, createHostRpcBridge(bridgeClient, hostId));
}

export function localHostId(): string | null {
  return ownHostId;
}

export function resetHostBridgeForTests(): void {
  unregisterOwn?.();
  unregisterOwn = null;
  ownHostId = null;
  bridgeClient = null;
  delete (globalThis as Record<string, unknown>)[BRIDGE_KEY];
}
