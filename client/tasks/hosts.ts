import { useMemo, useRef } from "react";
import type { PaseoApi } from "@getpaseo/client";
import * as pluginClient from "@getpaseo/plugin/client";

export type HostConnectionStatus = "idle" | "connecting" | "online" | "offline" | "error";

export interface ResolvedHost {
  readonly serverId: string;
  readonly label: string;
  readonly status: HostConnectionStatus;
  readonly isPrimary: boolean;
  readonly api: PaseoApi | null;
}

export interface OnlineHostsState {
  readonly primary: ResolvedHost;
  readonly others: readonly ResolvedHost[];
  readonly online: readonly ResolvedHost[];
  readonly all: readonly ResolvedHost[];
}

interface HostSummaryLike {
  readonly serverId: string;
  readonly label: string;
  readonly status: HostConnectionStatus;
}

const EMPTY_CONFIGURED: readonly HostSummaryLike[] = [];

function useNoHosts(): readonly HostSummaryLike[] {
  return EMPTY_CONFIGURED;
}

type ClientWithHosts = typeof pluginClient & {
  useHosts?: () => readonly HostSummaryLike[];
  getPaseoClient?: (serverId: string) => PaseoApi;
};

const hostClient = pluginClient as ClientWithHosts;

function optionalClientExport<K extends keyof ClientWithHosts>(key: K): ClientWithHosts[K] | undefined {
  try {
    if (!Object.prototype.hasOwnProperty.call(hostClient, key)) return undefined;
    return hostClient[key];
  } catch {
    return undefined;
  }
}

const borrowedApis = new Map<string, PaseoApi>();

function borrowApi(serverId: string): PaseoApi | null {
  const getClient = optionalClientExport("getPaseoClient");
  if (typeof getClient !== "function") return null;
  const cached = borrowedApis.get(serverId);
  if (cached) return cached;
  try {
    const api = getClient(serverId);
    borrowedApis.set(serverId, api);
    return api;
  } catch {
    return null;
  }
}

function sameResolvedList(left: readonly ResolvedHost[], right: readonly ResolvedHost[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index]!;
    return (
      entry.serverId === other.serverId &&
      entry.label === other.label &&
      entry.status === other.status &&
      entry.isPrimary === other.isPrimary &&
      entry.api === other.api
    );
  });
}

function sameResolvedHost(left: ResolvedHost, right: ResolvedHost): boolean {
  return (
    left.serverId === right.serverId &&
    left.label === right.label &&
    left.status === right.status &&
    left.isPrimary === right.isPrimary &&
    left.api === right.api
  );
}

/** Reset cached borrowed clients (tests only). */
export function resetBorrowedHostApisForTests(): void {
  borrowedApis.clear();
}

/** Resolves a host client outside React hooks when a specific serverId is targeted. */
export function resolveHostApi(
  serverId: string | null | undefined,
  primaryHostId: string,
  primaryPaseo: PaseoApi,
): PaseoApi {
  if (!serverId || serverId === primaryHostId) return primaryPaseo;
  return borrowApi(serverId) ?? primaryPaseo;
}

/**
 * Resolves the primary host alongside all other online hosts known to the app.
 * Falls back cleanly to single-host mode when the runtime or test mock omits
 * `useHosts` or `getPaseoClient`.
 */
export function useOnlineHosts(
  primaryHost: { readonly id: string; readonly label: string },
  primaryPaseo: PaseoApi,
): OnlineHostsState {
  const exportedUseHosts = optionalClientExport("useHosts");
  const useHostsHook = typeof exportedUseHosts === "function" ? exportedUseHosts : useNoHosts;
  const configured = useHostsHook();
  const prevRef = useRef<OnlineHostsState | null>(null);

  const next = useMemo<OnlineHostsState>(() => {
    const all: ResolvedHost[] = [];
    let primary: ResolvedHost | null = null;
    const activeBorrowedIds = new Set<string>();

    for (const summary of configured) {
      if (summary.serverId === primaryHost.id) {
        primary = {
          serverId: primaryHost.id,
          label: summary.label || primaryHost.label,
          status: "online",
          isPrimary: true,
          api: primaryPaseo,
        };
        all.push(primary);
        continue;
      }
      if (summary.status !== "online") {
        borrowedApis.delete(summary.serverId);
        all.push({
          serverId: summary.serverId,
          label: summary.label,
          status: summary.status,
          isPrimary: false,
          api: null,
        });
        continue;
      }
      activeBorrowedIds.add(summary.serverId);
      const api = borrowApi(summary.serverId);
      all.push({
        serverId: summary.serverId,
        label: summary.label,
        status: summary.status,
        isPrimary: false,
        api,
      });
    }

    for (const key of [...borrowedApis.keys()]) {
      if (!activeBorrowedIds.has(key)) {
        borrowedApis.delete(key);
      }
    }

    if (!primary) {
      primary = {
        serverId: primaryHost.id,
        label: primaryHost.label,
        status: "online",
        isPrimary: true,
        api: primaryPaseo,
      };
      all.unshift(primary);
    }

    const online = all.filter((entry) => entry.status === "online" && entry.api !== null);
    const others = online.filter((entry) => !entry.isPrimary);
    return { primary, others, online, all };
  }, [configured, primaryHost.id, primaryHost.label, primaryPaseo]);

  const previous = prevRef.current;
  if (
    previous &&
    sameResolvedHost(previous.primary, next.primary) &&
    sameResolvedList(previous.others, next.others) &&
    sameResolvedList(previous.online, next.online) &&
    sameResolvedList(previous.all, next.all)
  ) {
    return previous;
  }
  prevRef.current = next;
  return next;
}
