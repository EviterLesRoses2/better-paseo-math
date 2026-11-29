import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { tasksDismissErrorRpc, tasksErrorDismissalsRpc } from "../../../shared/tasks-rpc";
import { getHostBridge, localHostId } from "../host-bridge";
import { rawAgentId, type TaskCard } from "../model";

type Entry = { agentId: string; error: string; dismissedAt: number };
let client: PluginClientContext | null = null;
let generation = 0;
const loadingHosts = new Set<string>();
const entriesByHost = new Map<string, Map<string, Entry>>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of [...listeners]) listener(); };

function hostMap(hostKey: string): Map<string, Entry> {
  let map = entriesByHost.get(hostKey);
  if (!map) {
    map = new Map<string, Entry>();
    entriesByHost.set(hostKey, map);
  }
  return map;
}

export function startErrorDismissals(next: PluginClientContext): () => void {
  client = next;
  const run = ++generation;
  entriesByHost.clear();
  loadingHosts.clear();
  notify();
  return () => {
    if (run !== generation) return;
    generation++;
    client = null;
    entriesByHost.clear();
    loadingHosts.clear();
    notify();
  };
}

function canUseDefaultClient(hostId?: string): boolean {
  if (!hostId) return true;
  const own = localHostId();
  return own === null || own === hostId;
}

function loadDismissals(hostId?: string): void {
  const hostKey = hostId ?? "";
  if (loadingHosts.has(hostKey)) return;
  const bridge = hostId ? getHostBridge(hostId) : null;
  const fetcher = bridge
    ? () => bridge.errorDismissals()
    : canUseDefaultClient(hostId) && client
      ? () => client!.rpc(tasksErrorDismissalsRpc, {})
      : null;
  if (!fetcher) return;
  const run = generation;
  loadingHosts.add(hostKey);
  void Promise.resolve().then(fetcher).then((result) => {
    if (run !== generation) return;
    const map = hostMap(hostKey);
    for (const entry of result.entries) if (!map.has(entry.agentId)) map.set(entry.agentId, entry);
    notify();
  }).catch((error: unknown) => {
    loadingHosts.delete(hostKey);
    console.error("Could not load dismissed task errors", error);
  });
}

function errorTime(card: TaskCard): number {
  return Math.max(0, card.errorOccurredAt ?? 0, ...[card.timing.lastUserMessageAt, card.timing.lastTurnEndedAt, card.timing.attentionAt]
    .map((time) => time ? Date.parse(time) || 0 : 0));
}

export function isErrorDismissed(card: TaskCard, entry: Entry | undefined): boolean {
  return !!entry && entry.error === card.error && errorTime(card) <= entry.dismissedAt;
}

export function useErrorDismissal(card: TaskCard): [boolean, () => Promise<void>] {
  const hostKey = card.hostId ?? "";
  const agentId = rawAgentId(card);
  useEffect(() => { if (card.error && !card.stoppedManually) loadDismissals(card.hostId); }, [card.hostId, card.error, card.stoppedManually]);
  const subscribe = useCallback((listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, []);
  const snapshot = useCallback(() => isErrorDismissed(card, entriesByHost.get(hostKey)?.get(agentId)), [card, hostKey, agentId]);
  const hidden = useSyncExternalStore(subscribe, snapshot, snapshot);
  const dismiss = useCallback(async () => {
    if (!card.error) return;
    const bridge = card.hostId ? getHostBridge(card.hostId) : null;
    const current = client;
    const canFallback = canUseDefaultClient(card.hostId) && current !== null;
    if (!bridge && !canFallback) throw new Error("Could not reach the plugin server.");
    const run = generation;
    const entry = bridge
      ? await bridge.dismissError({ agentId, error: card.error })
      : await current!.rpc(tasksDismissErrorRpc, { agentId, error: card.error });
    if (run !== generation) return;
    hostMap(hostKey).set(agentId, entry);
    notify();
  }, [card, hostKey, agentId]);
  return [hidden, dismiss];
}
