import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { PaseoApi } from "@getpaseo/client";
import { doneWindowMs } from "../../../shared/tasks-settings";
import type { OnlineHostsState, ResolvedHost } from "../hosts";
import {
  LANE_ORDER,
  rawAgentId,
  settledAt,
  type BoardCounts,
  type LaneId,
  type LaneModel,
  type TaskCard,
  type TaskChild,
  type TaskLabel,
  type TaskParentRef,
} from "../model";
import {
  getTaskStore,
  useTaskCounts,
  useTasks,
  type CountScope,
  type SidebarCounts,
  type TasksHandle,
  type TasksOptions,
  type TasksRefreshResult,
  type TasksSnapshot,
  type WorkspaceOption,
} from "./index";

export interface HostTaskEntry {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly snapshot: TasksHandle | TasksSnapshot;
  readonly api?: PaseoApi | null;
}

export interface HostCountEntry {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly counts: SidebarCounts;
}

function compareText(left: string, right: string): number {
  return left.localeCompare(right, undefined, { sensitivity: "base" });
}

function timestamp(value: string | null, missing: number): number {
  if (!value) return missing;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : missing;
}

function archivedOrderAt(card: TaskCard): string {
  return card.timing.archivedAt ?? card.timing.updatedAt;
}

function laneCompare(lane: LaneId): (left: TaskCard, right: TaskCard) => number {
  if (lane === "needs_input") {
    return (left, right) => timestamp(left.timing.attentionAt, Number.POSITIVE_INFINITY) - timestamp(right.timing.attentionAt, Number.POSITIVE_INFINITY);
  }
  if (lane === "running") {
    return (left, right) => timestamp(left.timing.turnStartedAt, Number.POSITIVE_INFINITY) - timestamp(right.timing.turnStartedAt, Number.POSITIVE_INFINITY);
  }
  if (lane === "review") {
    return (left, right) => timestamp(right.timing.attentionAt ?? right.timing.updatedAt, Number.NEGATIVE_INFINITY) - timestamp(left.timing.attentionAt ?? left.timing.updatedAt, Number.NEGATIVE_INFINITY);
  }
  if (lane === "done") {
    return (left, right) => timestamp(settledAt(right.timing), Number.NEGATIVE_INFINITY) - timestamp(settledAt(left.timing), Number.NEGATIVE_INFINITY);
  }
  return (left, right) => timestamp(archivedOrderAt(right), Number.NEGATIVE_INFINITY) - timestamp(archivedOrderAt(left), Number.NEGATIVE_INFINITY);
}

function scopedKey(hostId: string, rawId: string, collisions: ReadonlySet<string>): string {
  return collisions.has(rawId) ? `${hostId}::${rawId}` : rawId;
}

export function stripHostScopePrefix(scopedId: string, hostId: string): string {
  const prefix = `${hostId}::`;
  return scopedId.startsWith(prefix) ? scopedId.slice(prefix.length) : scopedId;
}

function addHostMembership(map: Map<string, Set<string>>, rawId: string | null | undefined, hostId: string): void {
  if (!rawId) return;
  let hosts = map.get(rawId);
  if (!hosts) {
    hosts = new Set<string>();
    map.set(rawId, hosts);
  }
  hosts.add(hostId);
}

function collidingIdsFrom(map: Map<string, Set<string>>): Set<string> {
  const out = new Set<string>();
  map.forEach((hosts, rawId) => {
    if (hosts.size >= 2) out.add(rawId);
  });
  return out;
}

interface CachedStampedCard {
  readonly signature: string;
  readonly card: TaskCard;
}

const stampedCardCache = new WeakMap<TaskCard, Map<string, CachedStampedCard>>();

function stampCard(
  card: TaskCard,
  hostId: string,
  hostLabel: string,
  collidingAgents: ReadonlySet<string>,
  collidingWorkspaces: ReadonlySet<string>,
  collidingProjects: ReadonlySet<string>,
): TaskCard {
  const baseAgentId = rawAgentId(card);
  const nextId = scopedKey(hostId, baseAgentId, collidingAgents);
  const baseWorkspaceId = card.location.rawWorkspaceId ?? card.location.workspaceId;
  const nextWorkspaceId = baseWorkspaceId ? scopedKey(hostId, baseWorkspaceId, collidingWorkspaces) : null;
  const baseProjectId = card.location.rawProjectId ?? card.location.projectId;
  const nextProjectId = baseProjectId ? scopedKey(hostId, baseProjectId, collidingProjects) : null;
  const parentCollides = card.parent ? collidingAgents.has(card.parent.id) : false;
  const childCollides = card.children.some((child) => collidingAgents.has(child.id));

  if (
    card.id === nextId &&
    card.agentId === baseAgentId &&
    card.hostId === hostId &&
    card.hostLabel === hostLabel &&
    card.location.workspaceId === nextWorkspaceId &&
    card.location.projectId === nextProjectId &&
    !parentCollides &&
    !childCollides
  ) {
    return card;
  }

  const signature = `${hostId}|${hostLabel}|${nextId}|${nextWorkspaceId ?? ""}|${nextProjectId ?? ""}|${parentCollides ? 1 : 0}|${childCollides ? 1 : 0}`;
  let byHost = stampedCardCache.get(card);
  const cached = byHost?.get(hostId);
  if (cached && cached.signature === signature) {
    return cached.card;
  }

  let nextLocation = card.location;
  if (nextLocation.workspaceId !== nextWorkspaceId || nextLocation.projectId !== nextProjectId) {
    nextLocation = {
      ...nextLocation,
      workspaceId: nextWorkspaceId,
      projectId: nextProjectId,
      ...(nextWorkspaceId !== baseWorkspaceId && baseWorkspaceId ? { rawWorkspaceId: baseWorkspaceId } : null),
      ...(nextProjectId !== baseProjectId && baseProjectId ? { rawProjectId: baseProjectId } : null),
    };
  }

  let nextParent: TaskParentRef | null = card.parent;
  if (nextParent && parentCollides) {
    nextParent = {
      ...nextParent,
      id: scopedKey(hostId, nextParent.id, collidingAgents),
    };
  }

  let nextChildren: TaskChild[] = card.children;
  if (childCollides) {
    nextChildren = card.children.map((child) => (
      collidingAgents.has(child.id)
        ? { ...child, id: scopedKey(hostId, child.id, collidingAgents) }
        : child
    ));
  }

  const stamped: TaskCard = {
    ...card,
    id: nextId,
    agentId: baseAgentId,
    hostId,
    hostLabel,
    location: nextLocation,
    parent: nextParent,
    children: nextChildren,
  };

  if (!byHost) {
    byHost = new Map<string, CachedStampedCard>();
    stampedCardCache.set(card, byHost);
  }
  byHost.set(hostId, { signature, card: stamped });
  return stamped;
}

function collectCollisions(entries: readonly HostTaskEntry[]): {
  agents: Set<string>;
  workspaces: Set<string>;
  projects: Set<string>;
} {
  if (entries.length <= 1) {
    return { agents: new Set(), workspaces: new Set(), projects: new Set() };
  }
  const agentHosts = new Map<string, Set<string>>();
  const workspaceHosts = new Map<string, Set<string>>();
  const projectHosts = new Map<string, Set<string>>();

  entries.forEach((entry) => {
    const { hostId, snapshot } = entry;
    LANE_ORDER.forEach((lane) => {
      snapshot.lanes[lane].cards.forEach((card) => {
        addHostMembership(agentHosts, rawAgentId(card), hostId);
        addHostMembership(workspaceHosts, card.location.rawWorkspaceId ?? card.location.workspaceId, hostId);
        addHostMembership(projectHosts, card.location.rawProjectId ?? card.location.projectId, hostId);
      });
    });
    snapshot.byId.forEach((card) => {
      addHostMembership(agentHosts, rawAgentId(card), hostId);
      addHostMembership(workspaceHosts, card.location.rawWorkspaceId ?? card.location.workspaceId, hostId);
      addHostMembership(projectHosts, card.location.rawProjectId ?? card.location.projectId, hostId);
    });
    snapshot.workspaces.forEach((workspace) => {
      addHostMembership(workspaceHosts, workspace.id, hostId);
      addHostMembership(projectHosts, workspace.rawProjectId ?? workspace.projectId, hostId);
    });
  });

  return {
    agents: collidingIdsFrom(agentHosts),
    workspaces: collidingIdsFrom(workspaceHosts),
    projects: collidingIdsFrom(projectHosts),
  };
}

function mergeWorkspaceOptions(
  entries: readonly HostTaskEntry[],
  collidingWorkspaces: ReadonlySet<string>,
  collidingProjects: ReadonlySet<string>,
): WorkspaceOption[] {
  const byId = new Map<string, WorkspaceOption>();
  entries.forEach((entry) => {
    entry.snapshot.workspaces.forEach((workspace) => {
      const id = scopedKey(entry.hostId, workspace.id, collidingWorkspaces);
      const rawProjectId = workspace.rawProjectId ?? workspace.projectId;
      const projectId = scopedKey(entry.hostId, rawProjectId, collidingProjects);
      if (byId.has(id)) return;
      byId.set(id, {
        ...workspace,
        id,
        projectId,
        hostId: entry.hostId,
        hostLabel: entry.hostLabel,
        rawProjectId,
      });
    });
  });
  return [...byId.values()].sort(
    (left, right) => compareText(left.projectName, right.projectName) || compareText(left.name, right.name),
  );
}

export function mergeTaskSnapshots(
  entries: readonly HostTaskEntry[],
  _options: TasksOptions,
): TasksSnapshot {
  const collisions = collectCollisions(entries);
  const byId = new Map<string, TaskCard>();
  const lanes = {} as Record<LaneId, LaneModel>;

  LANE_ORDER.forEach((lane) => {
    const seen = new Set<string>();
    const cards: TaskCard[] = [];
    let hasMore = false;
    let loading = false;
    let anyInitialLoading = false;

    entries.forEach((entry) => {
      const laneModel = entry.snapshot.lanes[lane];
      if (laneModel.hasMore) hasMore = true;
      if (laneModel.loading) loading = true;
      if (laneModel.initialLoading) anyInitialLoading = true;
      laneModel.cards.forEach((card) => {
        const stamped = stampCard(
          card,
          entry.hostId,
          entry.hostLabel,
          collisions.agents,
          collisions.workspaces,
          collisions.projects,
        );
        if (seen.has(stamped.id)) return;
        seen.add(stamped.id);
        cards.push(stamped);
        byId.set(stamped.id, stamped);
      });
    });

    cards.sort(laneCompare(lane));
    lanes[lane] = {
      id: lane,
      cards,
      hasMore,
      initialLoading: anyInitialLoading && cards.length === 0,
      loading,
    };
  });

  // Also include extra byId entries (for example parents outside active lanes) so parent lookup works.
  entries.forEach((entry) => {
    entry.snapshot.byId.forEach((card) => {
      const stamped = stampCard(
        card,
        entry.hostId,
        entry.hostLabel,
        collisions.agents,
        collisions.workspaces,
        collisions.projects,
      );
      if (!byId.has(stamped.id)) byId.set(stamped.id, stamped);
    });
  });

  const providersById = new Map<string, string>();
  const labelsByName = new Map<string, TaskLabel>();
  entries.forEach((entry) => {
    entry.snapshot.providers.forEach((provider) => {
      if (!providersById.has(provider.id)) providersById.set(provider.id, provider.label);
    });
    entry.snapshot.labels.forEach((label) => {
      if (!labelsByName.has(label.name)) labelsByName.set(label.name, label);
    });
  });

  const counts: BoardCounts = {
    needsInput: lanes.needs_input.cards.length,
    running: lanes.running.cards.length,
    review: lanes.review.cards.length,
    done: lanes.done.cards.length,
    archived: lanes.archived.cards.length,
  };

  const anyReady = entries.length === 0 || entries.some((entry) => entry.snapshot.ready);
  const firstError = entries.map((entry) => entry.snapshot.error).find((err) => err !== null && err !== undefined) ?? null;

  return {
    lanes,
    counts,
    byId,
    workspaces: mergeWorkspaceOptions(entries, collisions.workspaces, collisions.projects),
    providers: [...providersById].map(([id, label]) => ({ id, label })).sort((left, right) => compareText(left.label, right.label)),
    labels: [...labelsByName.values()].sort((left, right) => compareText(left.name, right.name)),
    hosts: entries.map((entry) => ({ id: entry.hostId, label: entry.hostLabel })),
    ready: anyReady,
    error: anyReady ? null : firstError,
  };
}

function collectCountCardCollisions(entries: readonly HostCountEntry[]): {
  agents: Set<string>;
  workspaces: Set<string>;
  projects: Set<string>;
} {
  if (entries.length <= 1) {
    return { agents: new Set(), workspaces: new Set(), projects: new Set() };
  }
  const agentHosts = new Map<string, Set<string>>();
  const workspaceHosts = new Map<string, Set<string>>();
  const projectHosts = new Map<string, Set<string>>();

  entries.forEach((entry) => {
    const scan = (list: TaskCard[] | undefined) => {
      if (!list) return;
      list.forEach((card) => {
        addHostMembership(agentHosts, rawAgentId(card), entry.hostId);
        addHostMembership(workspaceHosts, card.location.rawWorkspaceId ?? card.location.workspaceId, entry.hostId);
        addHostMembership(projectHosts, card.location.rawProjectId ?? card.location.projectId, entry.hostId);
      });
    };
    scan(entry.counts.hidden);
    scan(entry.counts.questions);
  });

  return {
    agents: collidingIdsFrom(agentHosts),
    workspaces: collidingIdsFrom(workspaceHosts),
    projects: collidingIdsFrom(projectHosts),
  };
}

export function mergeSidebarCounts(entries: readonly HostCountEntry[]): SidebarCounts {
  const collisions = collectCountCardCollisions(entries);
  let needsInput = 0;
  let running = 0;
  let review = 0;
  let ready = entries.length === 0;
  let hasHidden = false;
  let hasQuestions = false;
  const hidden: TaskCard[] = [];
  const questions: TaskCard[] = [];

  entries.forEach((entry) => {
    needsInput += entry.counts.needsInput;
    running += entry.counts.running;
    review += entry.counts.review;
    if (entry.counts.ready) ready = true;
    if (entry.counts.hidden !== undefined) {
      hasHidden = true;
      entry.counts.hidden.forEach((card) => {
        hidden.push(
          stampCard(
            card,
            entry.hostId,
            entry.hostLabel,
            collisions.agents,
            collisions.workspaces,
            collisions.projects,
          ),
        );
      });
    }
    if (entry.counts.questions !== undefined) {
      hasQuestions = true;
      entry.counts.questions.forEach((card) => {
        questions.push(
          stampCard(
            card,
            entry.hostId,
            entry.hostLabel,
            collisions.agents,
            collisions.workspaces,
            collisions.projects,
          ),
        );
      });
    }
  });

  if (questions.length > 1) {
    questions.sort(laneCompare("needs_input"));
  }

  return {
    needsInput,
    running,
    review,
    ready,
    ...(hasHidden ? { hidden } : null),
    ...(hasQuestions ? { questions } : null),
  };
}

interface SecondaryStoreEntry {
  readonly host: ResolvedHost;
  readonly snapshot: TasksHandle;
}

const EMPTY_SECONDARIES: readonly SecondaryStoreEntry[] = [];
const EMPTY_COUNT_SECONDARIES: readonly HostCountEntry[] = [];

function noUnsubscribe(): () => void {
  return () => {};
}

function emptySecondaries(): readonly SecondaryStoreEntry[] {
  return EMPTY_SECONDARIES;
}

function emptyCountSecondaries(): readonly HostCountEntry[] {
  return EMPTY_COUNT_SECONDARIES;
}

function maybeTasksHandle(value: TasksHandle | TasksSnapshot): TasksHandle | null {
  return typeof (value as Partial<TasksHandle>).refresh === "function" ? (value as TasksHandle) : null;
}

function stampSingleHostSnapshot(primary: TasksHandle, primaryHost: ResolvedHost): TasksSnapshot | null {
  const { serverId, label } = primaryHost;
  const needsCardStamp = (card: TaskCard) => !card.hostLabel || !card.hostId;
  let anyCardChanged = false;

  LANE_ORDER.forEach((lane) => {
    if (!anyCardChanged && primary.lanes[lane].cards.some(needsCardStamp)) {
      anyCardChanged = true;
    }
  });

  if (!anyCardChanged) {
    primary.byId.forEach((card) => {
      if (!anyCardChanged && needsCardStamp(card)) anyCardChanged = true;
    });
  }

  const needsWorkspaceStamp = primary.workspaces.some((ws) => !ws.hostId || !ws.hostLabel);
  if (!anyCardChanged && !needsWorkspaceStamp && primary.hosts && primary.hosts.length > 0) {
    return null;
  }

  const emptySet = new Set<string>();
  const lanes = {} as Record<LaneId, LaneModel>;
  const byId = new Map<string, TaskCard>();

  LANE_ORDER.forEach((lane) => {
    const laneModel = primary.lanes[lane];
    const cards = anyCardChanged
      ? laneModel.cards.map((card) => {
          const stamped = stampCard(card, card.hostId ?? serverId, card.hostLabel ?? label, emptySet, emptySet, emptySet);
          byId.set(stamped.id, stamped);
          return stamped;
        })
      : laneModel.cards;
    if (!anyCardChanged) {
      cards.forEach((card) => byId.set(card.id, card));
    }
    lanes[lane] = cards === laneModel.cards ? laneModel : { ...laneModel, cards };
  });

  primary.byId.forEach((card) => {
    const stamped = anyCardChanged
      ? stampCard(card, card.hostId ?? serverId, card.hostLabel ?? label, emptySet, emptySet, emptySet)
      : card;
    if (!byId.has(stamped.id)) byId.set(stamped.id, stamped);
  });

  const workspaces = needsWorkspaceStamp
    ? primary.workspaces.map((ws) => ({
        ...ws,
        hostId: ws.hostId ?? serverId,
        hostLabel: ws.hostLabel ?? label,
        rawProjectId: ws.rawProjectId ?? ws.projectId,
      }))
    : primary.workspaces;

  return {
    lanes: anyCardChanged ? lanes : primary.lanes,
    counts: primary.counts,
    byId: anyCardChanged ? byId : primary.byId,
    workspaces,
    providers: primary.providers,
    labels: primary.labels,
    hosts: primary.hosts && primary.hosts.length > 0 ? primary.hosts : [{ id: serverId, label }],
    ready: primary.ready,
    error: primary.error,
  };
}

/**
 * Aggregates live tasks from the primary host and all currently online remote hosts.
 * Unconditionally calls `useTasks` for the primary host so React Hook ordering and
 * existing single-host unit tests remain invariant.
 */
export function useMultiHostTasks(
  hosts: OnlineHostsState,
  options: TasksOptions,
  beforeRelease?: (paseo: PaseoApi) => void,
): TasksHandle {
  const primaryHandle = useTasks(hosts.primary.api!, options, beforeRelease, hosts.primary.serverId);

  const secondaryTargets = useMemo(() => {
    if (typeof getTaskStore !== "function" || hosts.others.length === 0) return [];
    const out: Array<{ host: ResolvedHost; store: ReturnType<typeof getTaskStore> }> = [];
    hosts.others.forEach((host) => {
      if (!host.api) return;
      out.push({ host, store: getTaskStore(host.api, host.serverId) });
    });
    return out;
  }, [hosts.others]);

  const archived = options.includeDone && options.includeArchived === true;
  useLayoutEffect(() => {
    secondaryTargets.forEach((target) => {
      target.store.setArchivedLane(archived);
    });
  }, [secondaryTargets, archived]);

  const beforeReleaseRef = useRef(beforeRelease);
  beforeReleaseRef.current = beforeRelease;

  const secondaryFeed = useMemo(() => {
    if (secondaryTargets.length === 0) {
      return {
        subscribe: noUnsubscribe,
        read: emptySecondaries,
      };
    }
    let lastEntries: readonly SecondaryStoreEntry[] = EMPTY_SECONDARIES;
    return {
      subscribe(listener: () => void) {
        const releases = secondaryTargets.map((target) => ({
          api: target.host.api,
          release: target.store.subscribe(listener, { board: true, done: options.includeDone }),
        }));
        return () => {
          releases.forEach((entry) => {
            if (entry.api) beforeReleaseRef.current?.(entry.api);
            entry.release();
          });
        };
      },
      read(): readonly SecondaryStoreEntry[] {
        const next: SecondaryStoreEntry[] = secondaryTargets.map((target) => ({
          host: target.host,
          snapshot: target.store.getSnapshot(options),
        }));
        if (
          lastEntries.length === next.length &&
          lastEntries.every((item, index) => item.host === next[index]!.host && item.snapshot === next[index]!.snapshot)
        ) {
          return lastEntries;
        }
        lastEntries = next;
        return next;
      },
    };
  }, [secondaryTargets, options.doneWindow, options.includeDone, options.includeArchived]);

  const secondaryEntries = useSyncExternalStore(secondaryFeed.subscribe, secondaryFeed.read, secondaryFeed.read);

  const apiByHostId = useMemo(() => {
    const map = new Map<string, PaseoApi>();
    if (hosts.primary.api) map.set(hosts.primary.serverId, hosts.primary.api);
    hosts.others.forEach((host) => {
      if (host.api) map.set(host.serverId, host.api);
    });
    return map;
  }, [hosts]);

  const apiForHost = useCallback((hostId: string) => apiByHostId.get(hostId) ?? null, [apiByHostId]);

  const searchOwnersRef = useRef<Set<object>>(new Set());
  useEffect(() => {
    if (searchOwnersRef.current.size === 0) return;
    secondaryEntries.forEach((entry) => {
      searchOwnersRef.current.forEach((owner) => {
        entry.snapshot.beginHistorySearch?.(owner);
      });
    });
  }, [secondaryEntries]);

  return useMemo<TasksHandle>(() => {
    if (secondaryEntries.length === 0) {
      const single = stampSingleHostSnapshot(primaryHandle, hosts.primary);
      if (!single && typeof primaryHandle.apiForHost === "function") {
        return primaryHandle;
      }
      const patched = single ?? primaryHandle;
      return {
        ...primaryHandle,
        ...patched,
        apiForHost,
        requestProjectIcon: (projectId: string, hostId?: string) => {
          const targetId = hostId && projectId.startsWith(`${hostId}::`)
            ? stripHostScopePrefix(projectId, hostId)
            : projectId;
          primaryHandle.requestProjectIcon(targetId);
        },
      };
    }

    const entries: HostTaskEntry[] = [
      {
        hostId: hosts.primary.serverId,
        hostLabel: hosts.primary.label,
        snapshot: primaryHandle,
        api: hosts.primary.api,
      },
      ...secondaryEntries.map((entry) => ({
        hostId: entry.host.serverId,
        hostLabel: entry.host.label,
        snapshot: entry.snapshot,
        api: entry.host.api,
      })),
    ];

    const merged = mergeTaskSnapshots(entries, options);
    const handles: Array<{ hostId: string; handle: TasksHandle }> = [];
    entries.forEach((entry) => {
      const handle = maybeTasksHandle(entry.snapshot);
      if (handle) handles.push({ hostId: entry.hostId, handle });
    });

    const handleByHostId = new Map<string, TasksHandle>();
    handles.forEach((item) => handleByHostId.set(item.hostId, item.handle));

    const parentTargets = new Map<string, Array<{ hostId: string; handle: TasksHandle; rawId: string }>>();
    merged.byId.forEach((card) => {
      if (!card.parent || !card.hostId) return;
      const handle = handleByHostId.get(card.hostId);
      if (!handle) return;
      const rawId = stripHostScopePrefix(card.parent.id, card.hostId);
      const list = parentTargets.get(card.parent.id) ?? [];
      if (!list.some((item) => item.hostId === card.hostId && item.rawId === rawId)) {
        list.push({ hostId: card.hostId, handle, rawId });
      }
      parentTargets.set(card.parent.id, list);
    });

    const projectTargets = new Map<string, Array<{ hostId: string; handle: TasksHandle; rawProjectId: string }>>();
    merged.workspaces.forEach((ws) => {
      if (!ws.hostId) return;
      const handle = handleByHostId.get(ws.hostId);
      if (!handle) return;
      const rawProjectId = ws.rawProjectId ?? stripHostScopePrefix(ws.projectId, ws.hostId);
      const list = projectTargets.get(ws.projectId) ?? [];
      if (!list.some((item) => item.hostId === ws.hostId && item.rawProjectId === rawProjectId)) {
        list.push({ hostId: ws.hostId, handle, rawProjectId });
      }
      projectTargets.set(ws.projectId, list);
    });
    merged.byId.forEach((card) => {
      const projectId = card.location.projectId;
      if (!projectId || !card.hostId) return;
      const handle = handleByHostId.get(card.hostId);
      if (!handle) return;
      const rawProjectId = card.location.rawProjectId ?? stripHostScopePrefix(projectId, card.hostId);
      const list = projectTargets.get(projectId) ?? [];
      if (!list.some((item) => item.hostId === card.hostId && item.rawProjectId === rawProjectId)) {
        list.push({ hostId: card.hostId, handle, rawProjectId });
      }
      projectTargets.set(projectId, list);
    });

    const historyBlocked = handles.some((item) => item.handle.historyBlocked === true);
    const historyError = handles.map((item) => item.handle.historyError).find((err) => Boolean(err)) ?? null;

    return {
      ...merged,
      apiForHost,
      historyBlocked,
      historyError,
      clearHistoryError: () => {
        handles.forEach((item) => item.handle.clearHistoryError?.());
      },
      loadMoreSearch: (current: () => boolean) => {
        handles.forEach((item) => item.handle.loadMoreSearch?.(current));
      },
      beginHistorySearch: (owner: object) => {
        searchOwnersRef.current.add(owner);
        handles.forEach((item) => item.handle.beginHistorySearch?.(owner));
      },
      endHistorySearch: (owner: object) => {
        searchOwnersRef.current.delete(owner);
        handles.forEach((item) => item.handle.endHistorySearch?.(owner));
      },
      refresh: async (): Promise<TasksRefreshResult> => {
        const results = await Promise.all(handles.map((item) => item.handle.refresh()));
        if (results.every((result) => result === "superseded")) return "superseded";
        if (results.some((result) => result === "failed")) return "failed";
        return "done";
      },
      loadMoreDone: () => {
        handles.forEach((item) => {
          if (item.handle.lanes.done.hasMore || item.handle.lanes.archived.hasMore) {
            item.handle.loadMoreDone();
          }
        });
      },
      resolveParent: (id: string) => {
        const card = merged.byId.get(id);
        if (card?.hostId) {
          const handle = handleByHostId.get(card.hostId);
          if (handle) {
            handle.resolveParent(rawAgentId(card));
            return;
          }
        }
        const targets = parentTargets.get(id);
        if (targets && targets.length > 0) {
          targets.forEach((target) => target.handle.resolveParent(target.rawId));
          return;
        }
        primaryHandle.resolveParent(stripHostScopePrefix(id, hosts.primary.serverId));
      },
      refreshParent: async (id: string): Promise<boolean | null> => {
        const card = merged.byId.get(id);
        if (card?.hostId) {
          const handle = handleByHostId.get(card.hostId);
          if (handle) return handle.refreshParent(rawAgentId(card));
        }
        const targets = parentTargets.get(id);
        if (targets && targets.length > 0) {
          for (const target of targets) {
            const archived = await target.handle.refreshParent(target.rawId);
            if (archived !== null) return archived;
          }
          return null;
        }
        return primaryHandle.refreshParent(stripHostScopePrefix(id, hosts.primary.serverId));
      },
      refreshReads: () => {
        handles.forEach((item) => item.handle.refreshReads());
      },
      refreshUnreads: () => {
        handles.forEach((item) => item.handle.refreshUnreads());
      },
      requestProjectIcon: (projectId: string, hostId?: string) => {
        if (hostId) {
          const handle = handleByHostId.get(hostId);
          if (handle) {
            handle.requestProjectIcon(stripHostScopePrefix(projectId, hostId));
            return;
          }
        }
        const targets = projectTargets.get(projectId);
        if (targets && targets.length > 0) {
          targets.forEach((target) => target.handle.requestProjectIcon(target.rawProjectId));
          return;
        }
        primaryHandle.requestProjectIcon(stripHostScopePrefix(projectId, hosts.primary.serverId));
      },
    };
  }, [
    primaryHandle,
    primaryHandle.lanes,
    primaryHandle.byId,
    primaryHandle.counts,
    primaryHandle.workspaces,
    primaryHandle.providers,
    primaryHandle.labels,
    primaryHandle.ready,
    primaryHandle.error,
    secondaryEntries,
    hosts.primary,
    options,
    apiForHost,
  ]);
}

function scopeForHost(scope: CountScope | undefined, hostId: string): CountScope | undefined {
  if (!scope) return undefined;
  const activeHostFilter = scope.filters.hostIds ?? [];
  if (activeHostFilter.length > 0 && !activeHostFilter.includes(hostId)) {
    return {
      ...scope,
      filters: {
        ...scope.filters,
        query: "",
        hostIds: [],
        workspaceIds: [],
        providers: ["__excluded_by_host__"],
        labels: [],
      },
    };
  }
  const hasPrefixedWorkspace = scope.filters.workspaceIds.some((id) => id.includes("::"));
  if (activeHostFilter.length === 0 && !hasPrefixedWorkspace) {
    return scope;
  }
  return {
    ...scope,
    filters: {
      ...scope.filters,
      hostIds: [],
      workspaceIds: hasPrefixedWorkspace
        ? scope.filters.workspaceIds.map((id) => stripHostScopePrefix(id, hostId))
        : scope.filters.workspaceIds,
    },
  };
}

/**
 * Aggregates sidebar counts across the primary host and all online remote hosts.
 */
export function useMultiHostTaskCounts(
  hosts: OnlineHostsState,
  review: boolean,
  scope?: CountScope,
  questions = false,
): SidebarCounts {
  const primaryScope = useMemo(
    () => scopeForHost(scope, hosts.primary.serverId),
    [scope, hosts.primary.serverId],
  );

  const primaryCounts = useTaskCounts(hosts.primary.api!, review, primaryScope, questions, hosts.primary.serverId);

  const secondaryTargets = useMemo(() => {
    if (typeof getTaskStore !== "function" || hosts.others.length === 0) return [];
    const out: Array<{ host: ResolvedHost; store: ReturnType<typeof getTaskStore> }> = [];
    hosts.others.forEach((host) => {
      if (!host.api) return;
      out.push({ host, store: getTaskStore(host.api, host.serverId) });
    });
    return out;
  }, [hosts.others]);

  const secondaryFeed = useMemo(() => {
    if (secondaryTargets.length === 0) {
      return {
        subscribe: noUnsubscribe,
        read: emptyCountSecondaries,
      };
    }
    let last: readonly HostCountEntry[] = EMPTY_COUNT_SECONDARIES;
    return {
      subscribe(listener: () => void) {
        const cleanups = secondaryTargets.map((target) => (
          target.store.subscribe(listener, { board: false, done: false, attention: review })
        ));
        return () => {
          cleanups.forEach((cleanup) => cleanup());
        };
      },
      read(): readonly HostCountEntry[] {
        const next: HostCountEntry[] = secondaryTargets.map((target) => {
          const targetScope = scopeForHost(scope, target.host.serverId);
          const counts = questions ? target.store.getQuestionCounts(targetScope) : target.store.getCounts(targetScope);
          return {
            hostId: target.host.serverId,
            hostLabel: target.host.label,
            counts,
          };
        });
        if (
          last.length === next.length &&
          last.every((item, index) => item.hostId === next[index]!.hostId && item.hostLabel === next[index]!.hostLabel && item.counts === next[index]!.counts)
        ) {
          return last;
        }
        last = next;
        return next;
      },
    };
  }, [secondaryTargets, review, questions, scope]);

  const secondaryCounts = useSyncExternalStore(secondaryFeed.subscribe, secondaryFeed.read, secondaryFeed.read);

  return useMemo(() => {
    if (secondaryCounts.length === 0) {
      return mergeSidebarCounts([
        { hostId: hosts.primary.serverId, hostLabel: hosts.primary.label, counts: primaryCounts },
      ]);
    }
    return mergeSidebarCounts([
      { hostId: hosts.primary.serverId, hostLabel: hosts.primary.label, counts: primaryCounts },
      ...secondaryCounts,
    ]);
  }, [primaryCounts, secondaryCounts, hosts.primary.serverId, hosts.primary.label]);
}

export function clearMultiHostDoneWindow(snapshot: TasksHandle, doneWindow: TasksOptions["doneWindow"]): boolean {
  const cutoff = doneWindowMs(doneWindow);
  return cutoff !== null && !snapshot.lanes.done.hasMore;
}
