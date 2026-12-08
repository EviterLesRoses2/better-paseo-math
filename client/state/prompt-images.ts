import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useAgent, useRpc } from "@getpaseo/plugin/client";
import {
  conversationPromptImagesRpc,
  type PromptImage,
  type PromptImagesEntry,
} from "../../shared/conversation-actions-rpc";

export interface PromptImageIdentity {
  messageId?: string;
  clientMessageId?: string;
  timestampMs?: number;
}

interface AgentCacheEntry {
  key: string;
  prompts: PromptImagesEntry[];
  inflightKey?: string;
}

const MAX_AGENT_CACHE = 64;
const TIMESTAMP_MATCH_TOLERANCE_MS = 2_000;
const EMPTY_IMAGES: readonly PromptImage[] = [];
const EMPTY_PROMPTS: readonly PromptImagesEntry[] = [];

const cache = new Map<string, AgentCacheEntry>();
const listeners = new Map<string, Set<() => void>>();

function subscribe(agentId: string, listener: () => void): () => void {
  let set = listeners.get(agentId);
  if (!set) listeners.set(agentId, set = new Set());
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) listeners.delete(agentId);
  };
}

function notify(agentId: string): void {
  for (const listener of listeners.get(agentId) ?? []) listener();
}

function setCachedPrompts(agentId: string, entry: AgentCacheEntry): void {
  cache.delete(agentId);
  cache.set(agentId, entry);
  while (cache.size > MAX_AGENT_CACHE) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

export function resetPromptImagesCache(): void {
  cache.clear();
}

export function matchPromptImages(
  prompts: readonly PromptImagesEntry[],
  identity: PromptImageIdentity,
): readonly PromptImage[] {
  if (prompts.length === 0) return EMPTY_IMAGES;
  if (identity.messageId) {
    const byMessageId = prompts.find((entry) => entry.messageId === identity.messageId);
    if (byMessageId) return byMessageId.images;
  }
  if (identity.clientMessageId) {
    const byClientId = prompts.find((entry) => entry.clientMessageId === identity.clientMessageId);
    if (byClientId) return byClientId.images;
  }
  if (identity.timestampMs !== undefined && Number.isFinite(identity.timestampMs)) {
    let best: PromptImagesEntry | null = null;
    let bestDistance = Infinity;
    let tied = false;
    for (const entry of prompts) {
      if (entry.timestampMs === undefined) continue;
      const distance = Math.abs(entry.timestampMs - identity.timestampMs);
      if (distance > TIMESTAMP_MATCH_TOLERANCE_MS) continue;
      if (distance < bestDistance) {
        best = entry;
        bestDistance = distance;
        tied = false;
      } else if (distance === bestDistance) {
        tied = true;
      }
    }
    if (best && !tied) return best.images;
  }
  return EMPTY_IMAGES;
}

/**
 * Fetches daemon-stored `user_message` attachment image paths once per agent
 * (re-fetched when `lastUserMessageAt` advances) so enhanced user bubbles keep
 * pasted image previews when Paseo strips `images` from timeline transformers.
 */
export function usePromptImages(
  agentId: string,
  identity: PromptImageIdentity,
): readonly PromptImage[] {
  const fetchPromptImages = useRpc(conversationPromptImagesRpc);
  const lastUserMessageAt = useAgent(agentId, (agent) => {
    const snap = agent as { lastUserMessageAt?: string | null; lastActivityAt?: string } | undefined;
    return snap?.lastUserMessageAt ?? snap?.lastActivityAt ?? null;
  });
  const key = lastUserMessageAt ?? "";

  const sub = useCallback((listener: () => void) => subscribe(agentId, listener), [agentId]);
  const snapshot = useCallback(() => cache.get(agentId)?.prompts ?? EMPTY_PROMPTS, [agentId]);
  const prompts = useSyncExternalStore(sub, snapshot, snapshot);

  useEffect(() => {
    const existing = cache.get(agentId);
    if (existing && (existing.key === key || existing.inflightKey === key)) return;
    const nextEntry: AgentCacheEntry = {
      key: existing?.key ?? "__unloaded__",
      prompts: existing?.prompts ?? [],
      inflightKey: key,
    };
    setCachedPrompts(agentId, nextEntry);
    void Promise.resolve(fetchPromptImages({ agentId }))
      .then(
        (result) => {
          const current = cache.get(agentId);
          if (current && current.inflightKey !== undefined && current.inflightKey !== key) return;
          const loaded = Array.isArray(result?.prompts) ? result.prompts : [];
          setCachedPrompts(agentId, { key, prompts: loaded });
          notify(agentId);
        },
        () => {
          const current = cache.get(agentId);
          if (current && current.inflightKey !== undefined && current.inflightKey !== key) return;
          setCachedPrompts(agentId, { key, prompts: current?.prompts ?? [] });
        },
      );
  }, [agentId, fetchPromptImages, key]);

  return matchPromptImages(prompts, identity);
}
