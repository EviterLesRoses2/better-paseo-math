import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PaseoApi } from "@getpaseo/client";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { tasksAvailabilityRpc, unavailableTask, type TaskAvailability, type TaskIssue, type TaskOperation } from "../../shared/task-availability";
import type { TasksHandle } from "./data";
import { getHostBridge, subscribeHostBridge } from "./host-bridge";
import type { OnlineHostsState } from "./hosts";
import { LANE_ORDER, rawAgentId, type TaskCard } from "./model";

const CHECKING = unavailableTask({ code: "checking", detail: null });
const UNREACHABLE = unavailableTask({ code: "host_unavailable", detail: null });
const NO_PLUGIN_AVAILABILITY: TaskAvailability = { issue: null, blocked: {} };
export const TASK_AVAILABILITY_REFRESH_MS = 30_000;
// The measured first batch held 50 cards; smaller boards avoid a full daemon scan.
export const TASK_AVAILABILITY_LIST_MIN = 50;

/** The card and menu share the same reason, including operation-specific failures. */
export function taskOperationIssue(card: TaskCard, operation: TaskOperation): TaskIssue | undefined {
  return card.availability?.blocked[operation];
}

/** Unchanged cards retain their identity when a periodic check returns the same facts. */
export function withTaskAvailability(tasks: TasksHandle, states: ReadonlyMap<string, TaskAvailability>, cache: WeakMap<TaskCard, TaskCard>): TasksHandle {
  const decorate = (card: TaskCard) => {
    const availability = states.get(card.id) ?? CHECKING;
    const previous = cache.get(card);
    const next = availability.issue === null && Object.keys(availability.blocked).length === 0 ? card : previous?.availability === availability ? previous : { ...card, availability };
    cache.set(card, next);
    return next;
  };
  const byId = new Map([...tasks.byId].map(([id, card]) => [id, decorate(card)]));
  const lanes = { ...tasks.lanes };
  for (const id of LANE_ORDER) lanes[id] = { ...lanes[id], cards: lanes[id].cards.map(decorate) };
  return { ...tasks, byId, lanes };
}

type AvailabilityEntries = ReadonlyMap<string, TaskAvailability>;
const NONE: AvailabilityEntries = new Map();

/**
 * The last availability each host reported, per client, so a board mounted
 * again shows it at once. A late answer lands in its own host's entries and
 * never in the selected host's.
 */
function createAvailabilityStore() {
  const hosts = new Map<string, AvailabilityEntries>();
  const successful = new Map<string, Set<string>>();
  const versions = new Map<string, Map<string, number>>();
  let clock = 0;
  const listeners = new Set<() => void>();
  return {
    get: (hostId: string) => hosts.get(hostId) ?? NONE,
    hasSuccess: (hostId: string, agentId: string) => successful.get(hostId)?.has(agentId) ?? false,
    stamp: () => clock,
    version(hostId: string, agentId: string) { return versions.get(hostId)?.get(agentId) ?? 0; },
    advance(hostId: string, agentId: string) {
      let host = versions.get(hostId);
      if (!host) versions.set(hostId, host = new Map());
      host.set(agentId, ++clock);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    apply(hostId: string, entries: Array<{ agentId: string; availability: TaskAvailability }>, success = true) {
      if (success && entries.length) {
        let ids = successful.get(hostId);
        if (!ids) successful.set(hostId, ids = new Set());
        for (const entry of entries) ids.add(entry.agentId);
      }
      const current = hosts.get(hostId) ?? NONE;
      let next: Map<string, TaskAvailability> | null = null;
      for (const entry of entries) {
        if (JSON.stringify(current.get(entry.agentId)) === JSON.stringify(entry.availability)) continue;
        next ??= new Map(current);
        next.set(entry.agentId, entry.availability);
      }
      if (!next) return;
      hosts.set(hostId, next);
      for (const listener of listeners) listener();
    },
  };
}

const stores = new WeakMap<PaseoApi, ReturnType<typeof createAvailabilityStore>>();

function availabilityStore(paseo: PaseoApi) {
  let store = stores.get(paseo);
  if (!store) stores.set(paseo, store = createAvailabilityStore());
  return store;
}

/** Only an open, visible board probes its host; no timer or filesystem work per card. */
export function useTaskAvailability(tasks: TasksHandle, visible: boolean, hostId: string, _hosts?: OnlineHostsState) {
  const load = useRpc(tasksAvailabilityRpc);
  const latest = useRef(load);
  latest.current = load;
  const scope = useRef(hostId);
  scope.current = hostId;
  const [bridgeVersion, setBridgeVersion] = useState(0);
  useEffect(() => subscribeHostBridge(() => setBridgeVersion((value) => value + 1)), []);
  const store = availabilityStore(usePaseo());
  const get = useCallback(() => store.get(hostId), [store, hostId]);
  const states = useSyncExternalStore(store.subscribe, get, get);
  const cache = useMemo(() => new WeakMap<TaskCard, TaskCard>(), []);
  const polling = useRef<{ update(key: string): void } | null>(null);
  const cards = new Map(tasks.byId);
  for (const lane of LANE_ORDER) for (const card of tasks.lanes[lane].cards) cards.set(card.id, card);
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  void bridgeVersion;
  const key = JSON.stringify(
    [...cards.values()].map((card) => {
      const targetHostId = card.hostId ?? hostId;
      const hasBridge = targetHostId === hostId || Boolean(getHostBridge(targetHostId));
      return [
        card.id,
        targetHostId,
        rawAgentId(card),
        hasBridge ? "1" : "0",
        card.location.cwd,
        card.location.workspaceId,
        card.provider,
        card.model,
        card.archived,
      ];
    }),
  );
  const apply = useCallback((entries: Array<{ agentId: string; availability: TaskAvailability }>, success = true) => store.apply(hostId, entries, success), [store, hostId]);
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let generation = 0;
    let current = new Map<string, string>();
    let pending: Array<{ id: string; roundId: string | undefined; stamp: number; periodic: boolean }> = [];
    const inFlight = new Map<number, boolean>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let refreshDue = false;
    const enqueue = (ids: string[], roundId?: string, priority = false, periodic = false) => {
      const stamp = store.stamp();
      const entries = ids.map((id) => ({ id, roundId, stamp, periodic }));
      const index = priority ? pending.findIndex((entry) => entry.periodic) : -1;
      if (index >= 0) pending.splice(index, 0, ...entries);
      else pending.push(...entries);
    };
    const periodic = () => {
      const ids = [...current.keys()];
      const roundId = ids.length >= TASK_AVAILABILITY_LIST_MIN ? `${Date.now()}-${Math.random().toString(36).slice(2)}` : undefined;
      enqueue(ids, roundId, false, true);
      running = true;
      void drain(generation);
    };
    const drain = async (run: number) => {
      while (pending.length && !cancelled && generation === run) {
        const first = pending[0]!;
        let size = 0;
        while (size < 100 && size < pending.length && pending[size]!.roundId === first.roundId && pending[size]!.stamp === first.stamp && pending[size]!.periodic === first.periodic) size++;
        const selected = pending.splice(0, size);
        const batch = selected.map((entry) => entry.id);
        const stamp = first.stamp;
        const byHost = new Map<string, Array<{ cardId: string; rawId: string }>>();
        for (const cardId of batch) {
          const card = cardsRef.current.get(cardId);
          const targetHostId = card?.hostId ?? hostId;
          const rawId = card ? rawAgentId(card) : cardId;
          const list = byHost.get(targetHostId) ?? [];
          list.push({ cardId, rawId });
          byHost.set(targetHostId, list);
        }
        inFlight.set(run, first.periodic);
        try {
          for (const [targetHostId, group] of byHost) {
            if (cancelled || generation !== run) break;
            const isPrimary = targetHostId === hostId;
            const bridge = isPrimary ? null : getHostBridge(targetHostId);
            if (!isPrimary && !bridge) {
              apply(
                group
                  .filter((item) => store.version(hostId, item.cardId) <= stamp)
                  .map((item) => ({ agentId: item.cardId, availability: NO_PLUGIN_AVAILABILITY })),
                true,
              );
              continue;
            }
            const rawIds = group.map((item) => item.rawId);
            const cardIdsByRaw = new Map<string, string[]>();
            for (const item of group) {
              const list = cardIdsByRaw.get(item.rawId) ?? [];
              list.push(item.cardId);
              cardIdsByRaw.set(item.rawId, list);
            }
            try {
              const input = first.roundId ? { agentIds: rawIds, roundId: first.roundId } : { agentIds: rawIds };
              const result = bridge ? await bridge.availability(input) : await latest.current(input);
              if (!cancelled && generation === run) {
                const mapped: Array<{ agentId: string; availability: TaskAvailability }> = [];
                for (const entry of result.entries) {
                  const targetIds = cardIdsByRaw.get(entry.agentId) ?? [entry.agentId];
                  for (const cardId of targetIds) {
                    if (store.version(hostId, cardId) <= stamp) mapped.push({ agentId: cardId, availability: entry.availability });
                  }
                }
                apply(mapped);
              }
            } catch (error) {
              if (!cancelled && generation === run) {
                console.error("Task availability batch failed", error);
                apply(
                  group
                    .filter((item) => !store.get(hostId).has(item.cardId) && store.version(hostId, item.cardId) <= stamp)
                    .map((item) => ({ agentId: item.cardId, availability: UNREACHABLE })),
                  false,
                );
              }
            }
          }
        } finally {
          inFlight.delete(run);
        }
      }
      if (cancelled || generation !== run) return;
      running = false;
      if (refreshDue) {
        refreshDue = false;
        periodic();
        return;
      }
      if (current.size && !timer) timer = setTimeout(() => {
        timer = undefined;
        if (running) { refreshDue = true; return; }
        periodic();
      }, TASK_AVAILABILITY_REFRESH_MS);
    };
    polling.current = { update(nextKey) {
      const next = new Map((JSON.parse(nextKey) as string[][]).map((entry) => [entry[0]!, JSON.stringify(entry)]));
      const invalidated = [...current].some(([id, value]) => next.get(id) !== value);
      const changed = [...next].filter(([id, value]) => current.get(id) !== value).map(([id]) => id);
      const changedIds = new Set(changed);
      const unread = invalidated ? [...next.keys()].filter((id) => !changedIds.has(id) && !store.hasSuccess(hostId, id)) : [];
      current = next;
      if (invalidated) {
        if (inFlight.get(generation) || pending.some((entry) => entry.periodic)) refreshDue = true;
        generation += 1;
        pending = [];
        running = false;
      }
      if (!next.size) {
        clearTimeout(timer);
        timer = undefined;
        refreshDue = false;
        return;
      }
      if (changed.length || unread.length) enqueue([...changed, ...unread], undefined, true);
      if (!running && (pending.length || invalidated)) {
        running = true;
        void drain(generation);
      }
    } };
    return () => { cancelled = true; clearTimeout(timer); polling.current = null; };
  }, [visible, apply, store, hostId]);
  useEffect(() => { if (visible) polling.current?.update(key); }, [key, visible, store, hostId]);
  const check = useCallback(async (cardId: string, operation: TaskOperation) => {
    const card = cardsRef.current.get(cardId);
    const targetHostId = card?.hostId ?? hostId;
    const rawId = card ? rawAgentId(card) : cardId;
    const isPrimary = targetHostId === hostId;
    const bridge = isPrimary ? null : getHostBridge(targetHostId);
    store.advance(hostId, cardId);
    if (!isPrimary && !bridge) {
      apply([{ agentId: cardId, availability: NO_PLUGIN_AVAILABILITY }], true);
      return undefined;
    }
    try {
      const result = bridge
        ? await bridge.availability({ agentIds: [rawId] })
        : await latest.current({ agentIds: [rawId] });
      const matched = result.entries.find((entry) => entry.agentId === rawId);
      if (matched) apply([{ agentId: cardId, availability: matched.availability }]);
      if (scope.current !== hostId) return UNREACHABLE.issue!;
      return matched?.availability.blocked[operation];
    } catch {
      apply([{ agentId: cardId, availability: UNREACHABLE }], false);
      return UNREACHABLE.issue!;
    }
  }, [apply, hostId, store]);
  return { tasks: useMemo(() => withTaskAvailability(tasks, states, cache), [tasks, tasks.lanes, tasks.byId, states, cache]), check };
}
