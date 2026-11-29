import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { PaseoApi } from "@getpaseo/client";
import { type FirstPrompt, firstPromptStoreFor } from "./first-prompt";
import { requestSubagentFirstPrompt, subagentCacheKey, subagentFirstPrompts } from "./subagent-timeline";
import { LANE_ORDER, rawAgentId, type LaneId, type LaneModel, type TaskCard } from "../model";

export interface SearchCoverage {
  /** Tasks whose read is still running. */
  pending: number;
  /** Tasks whose first message (or conversation) has been read: "ready" and "none" both finish a read. */
  loaded: number;
}

export function searchTimelineEligible(card: TaskCard | undefined, cardById: (id: string) => TaskCard | undefined): boolean {
  if (!card?.autoReadTimeline || card.closed) return false;
  if (!card.subagent) return true;
  const parent = card.parent && cardById(card.parent.id);
  return parent?.autoReadTimeline === true && !parent.closed;
}

function timelineParent(card: TaskCard): string | undefined {
  return card.subagent ? card.parent?.id : undefined;
}

function canContinueSearchRead(card: TaskCard, cardById: (id: string) => TaskCard | undefined): boolean {
  const current = cardById(card.id);
  return current !== undefined && timelineParent(card) === timelineParent(current) && searchTimelineEligible(current, cardById);
}

/**
 * First-message search reads timelines only with positive snapshot evidence.
 * Cached messages still participate. Clearing search stops queued work.
 */
export function useSearchFirstPrompts(
  api: PaseoApi,
  lanes: Record<LaneId, LaneModel>,
  query: string,
  enabled = true,
  apiForCard?: (card: Pick<TaskCard, "hostId">) => PaseoApi,
) {
  const primaryStore = firstPromptStoreFor(api);
  const nextCards = useMemo(() => LANE_ORDER.flatMap((id) => lanes[id].cards), [lanes]);
  const cardsRef = useRef(nextCards);
  if (cardsRef.current.length !== nextCards.length || nextCards.some((card, index) => card !== cardsRef.current[index])) cardsRef.current = nextCards;
  const cards = cardsRef.current;
  const latestApiForCard = useRef(apiForCard);
  latestApiForCard.current = apiForCard;
  const nextCardStores = useMemo(() => {
    const stores = new Set([primaryStore]);
    if (apiForCard) {
      for (const card of cards) stores.add(firstPromptStoreFor(apiForCard(card)));
    }
    return [...stores];
  }, [primaryStore, apiForCard, cards]);
  const cardStoresRef = useRef(nextCardStores);
  if (
    cardStoresRef.current.length !== nextCardStores.length ||
    nextCardStores.some((store, index) => store !== cardStoresRef.current[index])
  ) {
    cardStoresRef.current = nextCardStores;
  }
  const cardStores = cardStoresRef.current;
  const claimedStoresRef = useRef(new Set([primaryStore]));
  for (const store of cardStores) claimedStoresRef.current.add(store);
  const active = Boolean(query.trim());
  const owner = useRef({}).current;
  useEffect(() => {
    if (!active) return;
    return () => {
      for (const store of claimedStoresRef.current) store.release(owner);
      claimedStoresRef.current = new Set([primaryStore]);
      subagentFirstPrompts.release(owner);
    };
  }, [active, primaryStore, owner]);
  const subscribe = useMemo(() => (listener: () => void) => {
    if (!active) return () => {};
    const unsubs = cardStores.map((store) => store.subscribe(listener));
    const subs = subagentFirstPrompts.subscribe(listener);
    return () => {
      for (const unsub of unsubs) unsub();
      subs();
    };
  }, [cardStores, active]);
  const snapshot = () => active ? `${cardStores.map((store) => store.version()).join(":")}:${subagentFirstPrompts.version()}` : "";
  const revision = useSyncExternalStore(subscribe, snapshot, snapshot);
  const byId = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  const latestCards = useRef(byId);
  latestCards.current = byId;
  const cardById = (id: string) => latestCards.current.get(id);
  const latestActive = useRef(active);
  latestActive.current = active && enabled;
  const requests = useRef(new Set<Promise<void>>());
  const enqueue = useRef<((cards: readonly TaskCard[]) => void) | null>(null);
  const wake = useRef<(() => void) | null>(null);
  const storeFor = (card: TaskCard) => firstPromptStoreFor(latestApiForCard.current?.(card) ?? api);
  // Card identities also change on token updates. Only eligibility or a new prompt
  // should restart the queue (a previously empty timeline may now have a message).
  const requestKey = useMemo(() => JSON.stringify(cards.map((card) => [card.id, card.hostId, searchTimelineEligible(card, (id) => byId.get(id)), timelineParent(card), card.timing.lastUserMessageAt])), [cards, byId]);
  useEffect(() => {
    if (!active) return;
    // Each retained callback needs its own binding in the Hermes bundle.
    cards.forEach((card) => {
      const prompts = card.subagent ? subagentFirstPrompts : firstPromptStoreFor(latestApiForCard.current?.(card) ?? api);
      const key = card.subagent ? subagentCacheKey(rawAgentId(card), card.hostId) : rawAgentId(card);
      prompts.claim(key, owner, () => latestActive.current && canContinueSearchRead(card, cardById));
    });
  }, [active, cards, revision, api, owner]);
  useEffect(() => {
    if (!active || !enabled) return;
    let live = true;
    let started = false;
    const queue = new Map<string, TaskCard>();
    const seen = new Map<string, string>();
    const eligible = (card: TaskCard | undefined) => searchTimelineEligible(card, cardById);
    const startRead = (id: string, card: TaskCard) => {
      const prompts = card.subagent ? subagentFirstPrompts : firstPromptStoreFor(latestApiForCard.current?.(card) ?? api);
      const promptKey = card.subagent ? subagentCacheKey(rawAgentId(card), card.hostId) : rawAgentId(card);
      if (prompts.read(promptKey).state === "ready") return;
      const canRead = () => live && latestActive.current && canContinueSearchRead(card, cardById);
      if (!canRead()) { seen.delete(id); return; }
      const parent = card.subagent ? cardById(card.parent!.id) : undefined;
      const parentRawId = parent ? rawAgentId(parent) : card.parent?.id ?? "";
      const request = card.subagent
        ? requestSubagentFirstPrompt(rawAgentId(card), parentRawId, canRead, owner, card.hostId)
        : prompts.request(rawAgentId(card), canRead, owner);
      requests.current.add(request);
      void request.finally(() => {
        requests.current.delete(request);
        if (live && prompts.read(promptKey).state === "idle") {
          const current = cardById(id);
          seen.delete(id);
          if (current && eligible(current)) queue.set(id, current);
        }
        wake.current?.();
      });
    };
    const work = () => {
      while (live && started && queue.size && requests.current.size < 4) {
        const [id, card] = queue.entries().next().value!;
        queue.delete(id);
        startRead(id, card);
      }
    };
    wake.current = work;
    enqueue.current = (next) => {
      for (const id of seen.keys()) if (!eligible(latestCards.current.get(id))) {
        seen.delete(id);
        queue.delete(id);
      }
      for (const card of next) {
        if (!eligible(card)) continue;
        const key = JSON.stringify([card.hostId ?? "", timelineParent(card), card.timing.lastUserMessageAt]);
        if (seen.get(card.id) === key) continue;
        seen.set(card.id, key);
        queue.set(card.id, card);
      }
      work();
    };
    const timer = setTimeout(() => { started = true; work(); }, 200);
    return () => { live = false; enqueue.current = null; wake.current = null; clearTimeout(timer); };
  }, [api, active, enabled, owner]);
  useEffect(() => { enqueue.current?.(cards); }, [requestKey, api, active, enabled]);

  const status = useMemo(
    () => createSearchCoverage(api, () => [...latestCards.current.values()], () => latestActive.current, (id) => latestCards.current.get(id), apiForCard),
    [api, apiForCard],
  );
  const nextMessages = useMemo(() => {
    const messages = new Map<string, string>();
    if (active) for (const card of cards) {
      const prompt = card.subagent
        ? subagentFirstPrompts.read(subagentCacheKey(rawAgentId(card), card.hostId))
        : storeFor(card).read(rawAgentId(card));
      if (prompt.state === "ready") messages.set(card.id, prompt.text);
    }
    return messages;
  }, [api, cards, active, revision]);
  // Loading/error count changes update leaf subscribers, not the lane filter.
  const messages = useRef(nextMessages);
  if (messages.current.size !== nextMessages.size || [...nextMessages].some(([id, text]) => messages.current.get(id) !== text)) messages.current = nextMessages;
  const coverage = status.read();
  return { messages: messages.current, coverage: { pending: coverage.pending, loaded: coverage.loaded }, status };
}

export interface SearchCoverageControl {
  subscribe(listener: () => void): () => void;
  read(): SearchCoverage;
  prompt(card: TaskCard): SearchPrompt;
}

export type SearchPrompt = FirstPrompt & { field?: "conversation" };

/** Shared by a card's retry and the board-wide failed batch. Recheck before every page. */
export function retrySearchPrompt(
  api: PaseoApi,
  card: TaskCard,
  cardById: (id: string) => TaskCard | undefined,
  owner?: object,
  active = () => true,
  apiForCard?: (card: Pick<TaskCard, "hostId">) => PaseoApi,
): Promise<void> {
  const ownerId = card.subagent ? card.parent?.id : card.id;
  const canRead = () => active() && canContinueSearchRead(card, cardById);
  if (!ownerId || !canRead()) return Promise.resolve();
  const parent = card.subagent ? cardById(ownerId) : undefined;
  return card.subagent
    ? requestSubagentFirstPrompt(rawAgentId(card), parent ? rawAgentId(parent) : ownerId, canRead, owner, card.hostId)
    : firstPromptStoreFor(apiForCard ? apiForCard(card) : api).request(rawAgentId(card), canRead, owner);
}

/** Leaf subscribers observe counts directly; a loading tick does not invalidate the board. */
export function createSearchCoverage(
  api: PaseoApi,
  getCards: () => readonly TaskCard[],
  isActive: () => boolean,
  cardById: (id: string) => TaskCard | undefined,
  apiForCard?: (card: Pick<TaskCard, "hostId">) => PaseoApi,
): SearchCoverageControl {
  const defaultStore = firstPromptStoreFor(api);
  const storeFor = (card: TaskCard) => (apiForCard ? firstPromptStoreFor(apiForCard(card)) : defaultStore);
  const keyFor = (card: TaskCard) => (card.subagent ? subagentCacheKey(rawAgentId(card), card.hostId) : rawAgentId(card));
  const readPrompt = (card: TaskCard) => (card.subagent ? subagentFirstPrompts : storeFor(card)).read(keyFor(card));
  const listeners = new Set<() => void>();
  let snapshot: SearchCoverage = { pending: 0, loaded: 0 };
  const pendingPrompt: FirstPrompt = { state: "idle" };
  const unavailable: FirstPrompt = { state: "error", unavailable: true };
  return {
    prompt(card) {
      const prompt = readPrompt(card);
      if (!searchTimelineEligible(card, cardById)) {
        return prompt.state === "idle" || prompt.state === "error" ? unavailable : prompt;
      }
      return prompt.state === "loading" || prompt.state === "idle" ? pendingPrompt : prompt;
    },
    subscribe(listener) {
      listeners.add(listener);
      const stores = new Set([defaultStore]);
      if (apiForCard) for (const card of getCards()) stores.add(firstPromptStoreFor(apiForCard(card)));
      const unsubs = [...stores].map((store) => store.subscribe(listener));
      const sub = subagentFirstPrompts.subscribe(listener);
      return () => {
        listeners.delete(listener);
        for (const unsub of unsubs) unsub();
        sub();
      };
    },
    read() {
      const next: SearchCoverage = { pending: 0, loaded: 0 };
      if (isActive()) for (const card of getCards()) {
        const prompt = readPrompt(card);
        if (prompt.state === "ready" || prompt.state === "none") { next.loaded++; continue; }
        // Failed and ineligible reads are neither pending nor loaded.
        if (prompt.state === "error") continue;
        if (!searchTimelineEligible(card, cardById)) continue;
        next.pending++;
      }
      if (next.pending !== snapshot.pending || next.loaded !== snapshot.loaded) snapshot = next;
      return snapshot;
    },
  };
}
