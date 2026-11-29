import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { SessionTokens } from "../../../shared/tasks-rpc";
import { getHostBridge, localHostId } from "../host-bridge";

/**
 * The tokens a running task's whole session has used, for the details card's
 * running turn. The plugin server reads them from the provider's session
 * files (`tasks.session-tokens`); the card asks while it shows a running task.
 */
export type SessionTokensLoader = (agentId: string) => Promise<SessionTokens | null>;

let loader: SessionTokensLoader | null = null;

export function setSessionTokensLoader(next: SessionTokensLoader | null): void {
  loader = next;
}

/** How often a running task's figure is read again. */
const POLL_MS = 5_000;

/** The last figure by host+agent, so a card opened again shows it at once. */
const known = new Map<string, SessionTokens>();
const listeners = new Map<string, Set<() => void>>();
/** One poll per host+agent, however many cards show it. */
const polls = new Map<string, { holders: number; stop(): void }>();

const same = (a: SessionTokens | null, b: SessionTokens | null) => a === b || (!!a && !!b && a.total === b.total && a.cached === b.cached);

function cacheKey(agentId: string, hostId?: string): string {
  return hostId ? `${hostId}\0${agentId}` : agentId;
}

function resolveLoader(hostId?: string): SessionTokensLoader | null {
  const bridge = hostId ? getHostBridge(hostId) : null;
  if (bridge) return (id) => bridge.sessionTokens({ agentId: id }).then((result) => result.tokens);
  if (!hostId || localHostId() === null || hostId === localHostId()) return loader;
  return null;
}

export function readSessionTokens(agentId: string, hostId?: string): SessionTokens | null {
  return known.get(cacheKey(agentId, hostId)) ?? null;
}

function publish(key: string, next: SessionTokens | null): void {
  if (same(known.get(key) ?? null, next)) return;
  if (next) known.set(key, next);
  else known.delete(key);
  for (const listener of listeners.get(key) ?? []) listener();
}

export function subscribeSessionTokens(agentId: string, listener: () => void, hostId?: string): () => void {
  const key = cacheKey(agentId, hostId);
  let set = listeners.get(key);
  if (!set) listeners.set(key, set = new Set());
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) listeners.delete(key);
  };
}

function startPoll(agentId: string, hostId?: string): () => void {
  const key = cacheKey(agentId, hostId);
  let live = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const read = () => {
    const load = resolveLoader(hostId);
    if (!load) return;
    load(agentId)
      .then((next) => { if (live) publish(key, next); })
      .catch(() => {
        // An older server without `tasks.session-tokens`, or a failed read: no figure.
      })
      .finally(() => {
        if (live) timer = setTimeout(read, POLL_MS);
      });
  };
  read();
  return () => {
    live = false;
    if (timer !== null) clearTimeout(timer);
  };
}

/** Keeps the agent's figure fresh while anyone holds it. */
export function retainSessionTokens(agentId: string, hostId?: string): () => void {
  const key = cacheKey(agentId, hostId);
  const poll = polls.get(key) ?? { holders: 0, stop: startPoll(agentId, hostId) };
  polls.set(key, poll);
  poll.holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    poll.holders -= 1;
    if (poll.holders > 0) return;
    poll.stop();
    if (polls.get(key) === poll) polls.delete(key);
  };
}

/** Null until read, when not active, or when the server has no figure. */
export function useSessionTokens(agentId: string, active: boolean, hostId?: string): SessionTokens | null {
  const id = active && agentId ? agentId : null;
  useEffect(() => (id === null ? undefined : retainSessionTokens(id, hostId)), [id, hostId]);
  const subscribe = useCallback((listener: () => void) => (id === null ? () => {} : subscribeSessionTokens(id, listener, hostId)), [id, hostId]);
  const get = useCallback(() => (id === null ? null : readSessionTokens(id, hostId)), [id, hostId]);
  return useSyncExternalStore(subscribe, get, get);
}
