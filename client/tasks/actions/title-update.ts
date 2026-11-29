import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import type { PaseoAgentTimelineHandle, PaseoApi } from "@getpaseo/client";
import { titleUndoRpc, titleUpdateRpc, type TitleUpdateState } from "../../../shared/title-generation";
import { getHostBridge, subscribeHostBridge } from "../host-bridge";
import { rawAgentId, type TaskCard } from "../model";

const IDLE: TitleUpdateState = { state: "idle" };
const RUNNING: TitleUpdateState = { state: "running" };
type Call = (input: { agentId: string; action: "start" | "status" }) => Promise<TitleUpdateState>;
/** Calls `onChunk` as the helper's reply streams in; returns its unsubscribe. */
type Watch = (helperId: string, onChunk: () => void) => () => void;

const POLL_MS = 1000;
/** Status asks, a second apart, before a followed job counts as not started. */
const ATTACH_ASKS = 5;
const streamed = (state: TitleUpdateState | undefined) => state?.state === "running" ? state.text : undefined;

/**
 * A job's state, polled until it settles. While the helper writes the title
 * its live timeline (`watch`) asks for the status at each chunk, so the
 * text streams in; the poll stays as the fallback.
 */
export function createTitleUpdateControl(call: Call, watch?: Watch, restore?: (input: { agentId: string; title: string; previousTitle: string }) => Promise<{ ok: boolean; error: string | null }>) {
  const states = new Map<string, TitleUpdateState>();
  const undo = new Map<string, { title: string; previousTitle: string; ready: boolean }>();
  const undoTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const undoHovers = new Map<string, Set<symbol>>();
  const listeners = new Set<() => void>();
  const interrupted = new Set<string>();
  /** Jobs the board follows without a click: they fail silently. */
  const quiet = new Set<string>();
  /** Status asks left for each job the board is waiting to see start. */
  const asksLeft = new Map<string, number>();
  let revealing: ReadonlySet<string> = new Set();
  const clearUndo = (id: string) => {
    const timer = undoTimers.get(id);
    if (timer) clearTimeout(timer);
    undoTimers.delete(id);
    undoHovers.delete(id);
    if (undo.delete(id)) for (const listener of listeners) listener();
  };
  const scheduleUndoExpiry = (id: string) => {
    const timer = undoTimers.get(id);
    if (timer) clearTimeout(timer);
    undoTimers.set(id, setTimeout(() => clearUndo(id), 5000));
  };
  const set = (id: string, state: TitleUpdateState) => {
    states.set(id, state);
    if ((state.state === "error" || state.state === "idle") && revealing.has(id)) {
      const next = new Set(revealing);
      next.delete(id);
      revealing = next;
    }
    for (const listener of listeners) listener();
  };
  const control = {
    /** The card keeps its place until its final title has been displayed. Stable between chunks. */
    revealing: () => revealing,
    finishReveal(agentId: string) {
      control.showUndo(agentId);
      if (!revealing.has(agentId)) return;
      const next = new Set(revealing);
      next.delete(agentId);
      revealing = next;
      for (const listener of listeners) listener();
    },
    /** Clears a shown error, or a result once the card shows its own title. */
    dismiss(agentId: string) {
      const state = states.get(agentId)?.state;
      if (state === "error" || state === "done") set(agentId, IDLE);
    },
    read: (id: string) => states.get(id) ?? IDLE,
    undoState: (id: string) => undo.get(id) ?? null,
    showUndo(agentId: string) {
      const item = undo.get(agentId);
      if (!item || item.ready) return;
      undo.set(agentId, { ...item, ready: true });
      scheduleUndoExpiry(agentId);
      for (const listener of listeners) listener();
    },
    enterUndo(agentId: string, surface: symbol) {
      if (!undo.get(agentId)?.ready) return;
      const hovers = undoHovers.get(agentId) ?? new Set<symbol>();
      hovers.add(surface);
      undoHovers.set(agentId, hovers);
      const timer = undoTimers.get(agentId);
      if (timer) clearTimeout(timer);
      undoTimers.delete(agentId);
    },
    leaveUndo(agentId: string, surface: symbol) {
      const hovers = undoHovers.get(agentId);
      if (!hovers?.delete(surface)) return;
      if (hovers.size) return;
      undoHovers.delete(agentId);
      if (undo.get(agentId)?.ready) scheduleUndoExpiry(agentId);
    },
    async undoTitle(agentId: string) {
      const item = undo.get(agentId);
      if (!item?.ready || !restore) return;
      const generated = states.get(agentId);
      clearUndo(agentId);
      const result = await restore({ agentId, title: item.title, previousTitle: item.previousTitle });
      if (!result.ok) throw new Error(result.error ?? "Could not restore the title.");
      if (states.get(agentId) === generated) set(agentId, IDLE);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start(agentId: string) {
      // A click on a job the board only follows makes its outcome the user's.
      quiet.delete(agentId);
      if (states.get(agentId)?.state === "running") return;
      clearUndo(agentId);
      revealing = new Set(revealing).add(agentId);
      set(agentId, RUNNING);
      follow(agentId, false);
    },
    /**
     * Follows a job the daemon started on its own (a title from the first
     * message) as `start` does, with the same sweep and the card held in place.
     * Asks a few times, since the daemon starts it a moment after the turn
     * starts; a job that is not running by then, or that fails, leaves the
     * card as it was. Another call while it waits starts the asks over.
     */
    attach(agentId: string) {
      if (states.get(agentId)?.state === "running") return;
      const waiting = asksLeft.has(agentId);
      asksLeft.set(agentId, ATTACH_ASKS);
      if (!waiting) follow(agentId, true);
    },
  };

  function follow(agentId: string, attach: boolean) {
    // A chunk during a status call asks again as soon as it returns.
    let nudged = false;
    let wake: (() => void) | null = null;
    const nudge = () => {
      nudged = true;
      wake?.();
    };
    const pause = () => new Promise<void>((resolve) => {
      const timer = setTimeout(() => wake?.(), nudged ? 0 : POLL_MS);
      wake = () => {
        clearTimeout(timer);
        wake = null;
        nudged = false;
        resolve();
      };
    });
    let watching: string | null = null;
    let unwatch: (() => void) | null = null;
    void (async () => {
      let result: TitleUpdateState = IDLE;
      if (attach) {
        try {
          for (;;) {
            asksLeft.set(agentId, asksLeft.get(agentId)! - 1);
            result = await call({ agentId, action: "status" });
            if (result.state === "running" || asksLeft.get(agentId)! <= 0) break;
            await pause();
          }
        } catch {
          result = IDLE;
        } finally {
          asksLeft.delete(agentId);
        }
        // Only a running job is this one: a settled result is an earlier job's.
        if (result.state !== "running" || states.get(agentId)?.state === "running") return;
        clearUndo(agentId);
        quiet.add(agentId);
        revealing = new Set(revealing).add(agentId);
        set(agentId, RUNNING);
      }
      try {
        if (!attach) result = await call({ agentId, action: interrupted.has(agentId) ? "status" : "start" });
        let failures = 0;
        while (result.state === "running") {
          if (streamed(result) !== streamed(states.get(agentId))) set(agentId, result);
          if (watch && result.helperId && result.helperId !== watching) {
            unwatch?.();
            watching = result.helperId;
            try {
              unwatch = watch(result.helperId, nudge);
            } catch {
              unwatch = null;
            }
          }
          await pause();
          try {
            result = await call({ agentId, action: "status" });
            failures = 0;
          } catch (error) {
            failures += 1;
            if (failures >= 3) throw error;
          }
        }
        interrupted.delete(agentId);
        if (result.state === "done") {
          if (result.previousTitle && restore) undo.set(agentId, { title: result.title, previousTitle: result.previousTitle, ready: false });
          set(agentId, result);
        }
        else if (quiet.has(agentId)) set(agentId, IDLE);
        else if (result.state === "idle") set(agentId, { state: "error", error: "The title generation task was lost. Please retry." });
        else set(agentId, result);
      } catch (error) {
        if (quiet.has(agentId)) {
          set(agentId, IDLE);
          return;
        }
        interrupted.add(agentId);
        set(agentId, { state: "error", error: `Status unavailable; the task may still be running. Retry to reconnect. ${error instanceof Error ? error.message : String(error)}` });
      } finally {
        quiet.delete(agentId);
        unwatch?.();
      }
    })();
  }
  return control;
}
export interface TitleUpdateMultiHostOptions {
  primaryHostId?: string;
  cardById?: (agentId: string) => TaskCard | undefined;
  apiForCard?: (card: TaskCard) => PaseoApi;
  hostIdFor?: (agentId: string) => string | undefined;
  rawIdFor?: (agentId: string) => string;
}

export type TitleUpdateControl = ReturnType<typeof createTitleUpdateControl> & {
  canUpdate?: (card: TaskCard) => boolean;
};

type CallRpc = (input: { agentId: string; action: "start" | "status"; mode: "apply" | "preview" }) => Promise<TitleUpdateState>;
type RestoreRpc = (input: { agentId: string; title: string; previousTitle: string }) => Promise<{ ok: boolean; error: string | null }>;

interface ControlHolder {
  control: ReturnType<typeof createTitleUpdateControl>;
  paseo: PaseoApi;
  call: CallRpc;
  restore: RestoreRpc;
  multi: TitleUpdateMultiHostOptions | undefined;
}

// Keep an in-flight action across board remounts, independently for each host API.
const holders = new WeakMap<PaseoApi, ControlHolder>();

function makeHolder(
  paseo: PaseoApi,
  mode: "apply" | "preview",
  initialCall: CallRpc,
  initialRestore: RestoreRpc,
  initialMulti: TitleUpdateMultiHostOptions | undefined,
): ControlHolder {
  const helperApis = new Map<string, PaseoApi>();
  const holder: ControlHolder = {
    control: null as unknown as ReturnType<typeof createTitleUpdateControl>,
    paseo,
    call: initialCall,
    restore: initialRestore,
    multi: initialMulti,
  };
  const resolveTarget = (boardId: string) => {
    const multi = holder.multi;
    const card = multi?.cardById?.(boardId);
    const cardHostId = card?.hostId ?? multi?.hostIdFor?.(boardId);
    const primaryHostId = multi?.primaryHostId;
    const isRemote = Boolean(cardHostId && primaryHostId && cardHostId !== primaryHostId);
    const rawId = card ? rawAgentId(card) : multi?.rawIdFor?.(boardId) ?? boardId;
    const api = card && multi?.apiForCard ? multi.apiForCard(card) : holder.paseo;
    return { cardHostId, isRemote, rawId, api };
  };
  holder.control = createTitleUpdateControl(
    async ({ agentId, action }) => {
      const { cardHostId, isRemote, rawId, api } = resolveTarget(agentId);
      const result = isRemote
        ? await (() => {
            const bridge = getHostBridge(cardHostId);
            if (!bridge) throw new Error("Title update bridge is unavailable for this host.");
            return bridge.titleUpdate({ agentId: rawId, action, mode });
          })()
        : await holder.call({ agentId: rawId, action, mode });
      if (result.state === "running" && result.helperId) {
        helperApis.set(result.helperId, api);
      }
      return result;
    },
    (helperId, onChunk) => watchReply(helperApis.get(helperId) ?? holder.paseo, helperId, onChunk),
    mode === "apply"
      ? async ({ agentId, title, previousTitle }) => {
          const { cardHostId, isRemote, rawId } = resolveTarget(agentId);
          if (isRemote) {
            const bridge = getHostBridge(cardHostId);
            if (!bridge) throw new Error("Title update bridge is unavailable for this host.");
            return bridge.titleUndo({ agentId: rawId, title, previousTitle });
          }
          return holder.restore({ agentId: rawId, title, previousTitle });
        }
      : undefined,
  );
  return holder;
}

export function useTitleUpdateControl(
  paseo: PaseoApi,
  mode: "apply" | "preview" = "apply",
  multi?: TitleUpdateMultiHostOptions,
): TitleUpdateControl {
  const call = useRpc(titleUpdateRpc);
  const restore = useRpc(titleUndoRpc);
  const [bridgeTick, setBridgeTick] = useState(0);
  useEffect(() => subscribeHostBridge(() => setBridgeTick((v) => v + 1)), []);

  const baseControl = useMemo(() => {
    const existing = mode === "apply" ? holders.get(paseo) : undefined;
    if (existing) {
      existing.paseo = paseo;
      existing.call = call;
      existing.restore = restore;
      existing.multi = multi;
      return existing.control;
    }
    const created = makeHolder(paseo, mode, call, restore, multi);
    if (mode === "apply") holders.set(paseo, created);
    return created.control;
  }, [paseo, call, restore, mode]);

  if (mode === "apply") {
    const existing = holders.get(paseo);
    if (existing) {
      existing.paseo = paseo;
      existing.call = call;
      existing.restore = restore;
      existing.multi = multi;
    }
  }

  const primaryHostId = multi?.primaryHostId;
  const canUpdate = useCallback(
    (card: TaskCard) => {
      const cardHostId = card.hostId;
      if (!cardHostId || !primaryHostId || cardHostId === primaryHostId) return true;
      return Boolean(getHostBridge(cardHostId));
    },
    [primaryHostId, bridgeTick],
  );

  return useMemo(() => ({ ...baseControl, canUpdate }), [baseControl, canUpdate]);
}

type LiveApi = { agents: { ref(id: string): { timeline: Pick<PaseoAgentTimelineHandle, "subscribe"> } } };

/** The helper's reply chunks, and a reconnect that may have missed some. */
export function watchReply(api: LiveApi, helperId: string, onChunk: () => void): () => void {
  const subscription = api.agents.ref(helperId).timeline.subscribe(({ event }) => {
    if (event.type === "subscription_restored" || (event.type === "timeline" && "item" in event && event.item.type === "assistant_message")) onChunk();
  });
  subscription.ready?.catch(() => {});
  return () => subscription();
}

const noSubscribe = () => () => {};
export function useTitleUpdateState(control: TitleUpdateControl | undefined, agentId: string): TitleUpdateState {
  const snapshot = () => control?.read(agentId) ?? IDLE;
  return useSyncExternalStore(control?.subscribe ?? noSubscribe, snapshot, snapshot);
}

export function useTitleUndoState(control: TitleUpdateControl | undefined, agentId: string) {
  const snapshot = () => control?.undoState(agentId) ?? null;
  return useSyncExternalStore(control?.subscribe ?? noSubscribe, snapshot, snapshot);
}
