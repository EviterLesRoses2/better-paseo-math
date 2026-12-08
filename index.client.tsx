import { contributeSidechat } from "./client/sidechat/contribute";
import type { PluginClientContext, PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import { z } from "zod";
import { contributeSettingsScreen } from "./client/settings-screen";
import { PluginUpdateIndicator } from "./client/plugin-update-indicator";
import { removeEmbeddedFonts, setEmbeddedFontLoader } from "./client/components/embed-fonts";
import { installChatFind } from "./client/components/chat-find";
import { installPointerFocusRing } from "./client/components/focus-ring";
import { getEnhancerPreferences } from "./client/preferences";
import { followPreference } from "./client/state/follow-preference";
import { readPreferencesAtStartup, watchPreferenceChanges } from "./client/state/preference-sync-slot";
import { perfSlashCommand } from "./client/debug/perf-command";
import { installTimelineLevelControl } from "./client/timeline-level-control";
import { loadMark } from "./client/debug/load-marks";
import { scheduleLoadTraceDump } from "./client/debug/load-trace";
import { transformCompaction, transformToolCallAt } from "./client/tools/transform";
import { hostDropsItem } from "./client/tools/host-dropped";
import { standardFoldActive } from "./client/tools/standard-fold";
import { transformNotification } from "./client/notice-transform";
import { agentMessageSchema } from "./client/tools/agent-message";
import { assistantRows, hasBrowserPromptFence, hasUiFence } from "./client/assistant-transform";
import { externalHistoryRows } from "./client/external-history";
import { embeddedFontsRpc } from "./shared/font-rpc";
import { markBitmapsRpc } from "./shared/mark-rpc";
import { setMarkLoader } from "./client/components/marks";
import { forkOriginSchema } from "./shared/conversation-actions-rpc";
import { ForkOriginCard } from "./client/components/fork-origin-card";
import { installComposerBridge } from "./client/state/composer-bridge";
import { contributeConversationCommands } from "./client/conversation-commands";
import { contributeWorkspaceNotes } from "./client/workspace-notes";
import { contributeTasks } from "./client/tasks/contribute";
import {
  LiveToolCallRenderer,
  LiveReasoningRenderer,
  LiveTodoRenderer,
  LiveUserMessageRenderer,
  LiveNoticeRenderer,
  LiveAssistantRenderer,
} from "./client/live-renderers";

type JsonValue = boolean | null | number | string | JsonValue[] | { [key: string]: JsonValue };

function toJsonValue(value: unknown): JsonValue {
  return value as JsonValue;
}

const PROMPT_IMAGE_URI = /^(?:data:image\/|blob:|file:\/\/)/i;
const PROMPT_IMAGE_URL = /^https?:\/\/\S+\.(?:png|jpe?g|gif|webp|avif|bmp|svg)(?:\?\S*)?$/i;

function inlinePromptImageUri(entry: unknown): string | null {
  if (typeof entry === "string") {
    return PROMPT_IMAGE_URI.test(entry) || PROMPT_IMAGE_URL.test(entry) ? entry : null;
  }
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  if (typeof record.uri === "string" && (PROMPT_IMAGE_URI.test(record.uri) || PROMPT_IMAGE_URL.test(record.uri))) {
    return record.uri;
  }
  if (typeof record.url === "string" && (PROMPT_IMAGE_URI.test(record.url) || PROMPT_IMAGE_URL.test(record.url))) {
    return record.url;
  }
  const mime = record.mimeType ?? record.mediaType ?? record.type;
  const data = record.data ?? record.base64;
  if (typeof mime === "string" && mime.startsWith("image/") && typeof data === "string" && data.length > 0) {
    return data.startsWith("data:") ? data : `data:${mime};base64,${data}`;
  }
  return null;
}

export default function contribute(client: PluginClientContext) {
  loadMark("contribute.start");
  // The daemon's preferences, asked for before anything else: iOS and Android
  // have no local copy, and a row's settings hook would ask only once rows
  // mount. A record that differs from the defaults reaches the transformers
  // below (`followPreference`) as soon as it answers, not one projection later.
  const stopPreferenceRead = readPreferencesAtStartup(client);
  // Other clients' changes, also while no plugin row or settings page is
  // mounted (the chat switch off): the switch must be able to come back on.
  const stopPreferenceWatch = watchPreferenceChanges(client);

  // Every chat contribution follows General → Enable Better Paseo chat. Off
  // leaves the whole timeline to Paseo; the Tasks board does not depend on it.
  const followChat = (install: () => () => void) =>
    followPreference("chatEnabled", () => (getEnhancerPreferences().chatEnabled ? install() : () => {}));
  const addChatTransformer = <ItemType extends PluginTimelineTransformerContribution["query"]["itemType"]>(
    contribution: PluginTimelineTransformerContribution<ItemType>,
  ) => followChat(() => client.addTimelineTransformer(contribution));

  const removeComposerBridge = installComposerBridge(client);
  const removeConversationCommands = followChat(() => contributeConversationCommands(client));
  const removeForkOrigin = client.addTimelineRenderer({
    kind: "omp-fork-origin", version: 1, schema: forkOriginSchema, Component: ForkOriginCard,
  });

  // The embedded Inter faces are read from the daemon and installed on first
  // use by a reader who picks them (`ensureEmbeddedFonts`); unloading
  // removes them.
  setEmbeddedFontLoader(() => client.rpc(embeddedFontsRpc, {}).then((result) => result.faces));
  const removeFonts = () => {
    setEmbeddedFontLoader(null);
    removeEmbeddedFonts();
  };
  // Brand marks are read from the daemon by id, batched per tick, as rows draw them.
  setMarkLoader((ids) => client.rpc(markBitmapsRpc, { ids }).then((result) => result.bitmaps));
  // Paseo's Ctrl+F cannot reveal rows this plugin draws; this bar can.
  const removeChatFind = followChat(installChatFind);
  // A clicked row, chip or button keeps no focus ring; Tab focus does.
  const removeFocusRing = installPointerFocusRing();

  // Configuration lives in the host Settings area: one page, with the chat
  // options and the Tasks board's as its two halves.
  const removeSettings = contributeSettingsScreen(client);
  // Older hosts do not offer an installed-plugin update indicator.
  const indicatorHost = client as PluginClientContext & { addUpdateIndicator?: (component: typeof PluginUpdateIndicator) => () => void };
  const removeUpdateIndicator = indicatorHost.addUpdateIndicator?.(PluginUpdateIndicator);

  // Live chat timeline interception: render real tool calls, reasoning, and todos with enhanced UI.
  // Standard folds successful edits into the assistant reply's work card
  // while the plugin draws that reply (`standardFoldActive`).
  const removeToolTransformer = followPreference(
    (preferences) => `${preferences.timelineLevel}|${standardFoldActive(preferences)}`,
    () => addChatTransformer({
    id: "omp-enhanced-tool-call",
    query: { itemType: "tool_call" },
    transform(input) {
      return transformToolCallAt(input, getEnhancerPreferences());
    },
  }));

  // Drawn by the tool row renderer, as a row like a call's.
  const removeCompactionTransformer = followPreference("timelineLevel", () => addChatTransformer({
    id: "omp-enhanced-compaction",
    query: { itemType: "compaction" },
    transform(input) {
      if (hostDropsItem(input.item, getEnhancerPreferences())) return { items: [] };
      return transformCompaction(input);
    },
  }));

  const removeToolRenderer = client.addTimelineRenderer({
    kind: "omp-tool-call",
    version: 1,
    schema: z.object({
      name: z.string(),
      status: z.string(),
      detail: z.record(z.string(), z.unknown()).optional(),
      callId: z.string().optional(),
      error: z.string().nullable().optional(),
      phase: z.string().optional(),
      approved: z.boolean().optional(),
      questionData: z.record(z.string(), z.unknown()).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
      agentMessage: agentMessageSchema.optional(),
    }),
    Component: LiveToolCallRenderer,
  });

  const removeReasoningTransformer = followPreference("timelineLevel", () => addChatTransformer({
    id: "omp-enhanced-reasoning",
    query: { itemType: "reasoning" },
    transform({ item, phase }) {
      if (item.type !== "reasoning") return undefined;
      if (hostDropsItem(item, getEnhancerPreferences())) return { items: [] };
      return {
        items: [
          {
            type: "plugin" as const,
            kind: "omp-reasoning",
            version: 1,
            data: {
              text: item.text,
              phase,
            },
          },
        ],
      };
    },
  }));

  const removeReasoningRenderer = client.addTimelineRenderer({
    kind: "omp-reasoning",
    version: 1,
    schema: z.object({
      text: z.string(),
      phase: z.string().optional(),
    }),
    Component: LiveReasoningRenderer,
  });

  const removeTodoTransformer = followPreference("timelineLevel", () => addChatTransformer({
    id: "omp-enhanced-todo",
    query: { itemType: "todo" },
    transform({ item, phase }) {
      if (item.type !== "todo") return undefined;
      if (hostDropsItem(item, getEnhancerPreferences())) return { items: [] };
      return {
        items: [
          {
            type: "plugin" as const,
            kind: "omp-todo",
            version: 1,
            data: {
              items: toJsonValue(item.items),
              phase,
            },
          },
        ],
      };
    },
  }));

  const removeTodoRenderer = client.addTimelineRenderer({
    kind: "omp-todo",
    version: 1,
    schema: z.object({
      items: z.array(z.record(z.string(), z.unknown())),
      phase: z.string().optional(),
    }),
    Component: LiveTodoRenderer,
  });

  // Registered again when the preference changes, so prompts already
  // projected follow it (see `followPreference`).
  const removeUserTransformer = followPreference("enhancedUserBubble", () =>
    addChatTransformer({
      id: "omp-enhanced-user-message",
      query: { itemType: "user_message" },
      transform({ item }) {
        if (item.type !== "user_message") return undefined;
        if (!getEnhancerPreferences().enhancedUserBubble) return undefined;
        // Paseo 0.17.4+ strips `images` and `attachments` from the plugin
        // transformer payload. If a host sends non-empty non-image attachments,
        // keep the native row; if it sends inline image URIs, carry them over.
        // Prompts whose images live only in daemon history are resolved by
        // `LiveUserMessageRenderer` via `conversation.prompt_images` + `file.image`.
        const { images, attachments } = item as typeof item & {
          images?: unknown;
          attachments?: unknown;
        };
        if (Array.isArray(attachments) && attachments.length > 0) {
          return undefined;
        }
        const inlineUris: string[] = [];
        if (Array.isArray(images) && images.length > 0) {
          let hasUnrenderable = false;
          for (const entry of images) {
            const uri = inlinePromptImageUri(entry);
            if (uri) inlineUris.push(uri);
            else hasUnrenderable = true;
          }
          if (hasUnrenderable && !item.messageId && !item.clientMessageId) {
            return undefined;
          }
        }
        // Both message ids ride along so the renderer can mark the card with
        // the id the chat outline scrolls to (see `prompt-anchor.ts`).
        // Replacing the item leaves the outline nothing to find otherwise.
        return {
          items: [
            {
              type: "plugin" as const,
              kind: "omp-user-message",
              version: 1,
              data: toJsonValue({
                text: item.text,
                ...(inlineUris.length > 0 ? { images: inlineUris } : {}),
                ...(item.messageId ? { messageId: item.messageId } : {}),
                ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
              }),
            },
          ],
        };
      },
    }),
  );

  const removeUserRenderer = client.addTimelineRenderer({
    kind: "omp-user-message",
    version: 1,
    schema: z.object({
      text: z.string(),
      images: z.array(z.string()).optional(),
      messageId: z.string().optional(),
      clientMessageId: z.string().optional(),
    }),
    Component: LiveUserMessageRenderer,
  });

  // The assistant's reply. The preference is read inside `transform`, and the
  // transformer is registered again when it changes, so replies already shown
  // follow it too; a reply the plugin should not own is left to the host or,
  // for ```ui/```app fences, to a plugin further down the chain that renders
  // them live.
  const removeAssistantTransformer = followPreference(
    (preferences) => !preferences.assistantMarkdown ? "host" : preferences.liveUiReplies ? "live-ui" : "markdown",
    () =>
      addChatTransformer({
        id: "omp-enhanced-assistant",
        query: { itemType: "assistant_message" },
        transform({ item, phase }) {
          if (item.type !== "assistant_message") return undefined;
          if (!getEnhancerPreferences().assistantMarkdown) return undefined;
          if (!item.text.trim()) return undefined;
          if (getEnhancerPreferences().liveUiReplies && hasUiFence(item.text, phase)) return undefined;
          if (hasBrowserPromptFence(item.text)) return undefined;
          return { items: externalHistoryRows(item.text, phase, item.messageId) ?? assistantRows(item.text, phase, item.messageId) };
        },
      }),
  );

  const removeAssistantRenderer = client.addTimelineRenderer({
    kind: "omp-assistant",
    version: 1,
    schema: z.object({ text: z.string(), phase: z.string().optional(),
      blockIndex: z.number().int().nonnegative().optional(), messageText: z.string().optional(),
      listContinuation: z.boolean().optional(), messageId: z.string().optional() }),
    Component: LiveAssistantRenderer,
  });

  // A host notice — the ⓘ row a finished background job produces — is the
  // same row the host draws for `error`: a level and a message, in its own
  // tinted rectangle. Paseo 0.14 lists `notification` among the transformable
  // item types, so both now go through `omp-notice` and read as the rest of
  // the timeline.

  const removeNotificationTransformer = addChatTransformer({
    id: "omp-enhanced-notification",
    query: { itemType: "notification" },
    transform: transformNotification,
  });

  const removeErrorTransformer = addChatTransformer({
    id: "omp-enhanced-error",
    query: { itemType: "error" },
    transform({ item }) {
      if (item.type !== "error") return undefined;
      return {
        items: [
          {
            type: "plugin" as const,
            kind: "omp-notice",
            version: 1,
            data: { level: "error", message: item.message, fatal: true },
          },
        ],
      };
    },
  });

  const removeNoticeRenderer = client.addTimelineRenderer({
    kind: "omp-notice",
    version: 1,
    schema: z.object({
      level: z.string(),
      message: z.string(),
      fatal: z.boolean().optional(),
    }),
    Component: LiveNoticeRenderer,
  });

  // Debug only: `/bp-perf on|off|reset|dump [label]` for hosts without a console.
  const removePerfCommand = client.addSlashCommand(perfSlashCommand);

  // General → Agent steps from the chat: a composer pill per agent, up before
  // its chat opens, and `/bp-timeline` for any agent.
  const removeTimelineLevelControl = installTimelineLevelControl(client);

  // The Tasks board: a screen, its sidebar entry and a Command Center item;
  // its options are the Tasks half of the settings page (docs/tasks-board.md).
  const removeTasks = contributeTasks(client);
  const removeSidechat = contributeSidechat(client);
  const removeWorkspaceNotes = contributeWorkspaceNotes(client);

  // Bench builds send this load's timing marks to the daemon machine.
  const stopLoadTrace = scheduleLoadTraceDump(client);
  loadMark("contribute.end");

  return () => {
    stopLoadTrace();
    stopPreferenceRead();
    stopPreferenceWatch();
    removeWorkspaceNotes();
    removeSidechat();
    removeTasks();
    removeConversationCommands();
    removeComposerBridge();
    removeForkOrigin();
    removeSettings();
    removeUpdateIndicator?.();
    removePerfCommand();
    removeTimelineLevelControl();
    removeFonts();
    setMarkLoader(null);
    removeFocusRing();
    removeChatFind();
    removeNotificationTransformer();
    removeToolTransformer();
    removeCompactionTransformer();
    removeToolRenderer();
    removeReasoningTransformer();
    removeReasoningRenderer();
    removeTodoTransformer();
    removeTodoRenderer();
    removeUserTransformer();
    removeUserRenderer();
    removeAssistantTransformer();
    removeAssistantRenderer();
    removeErrorTransformer();
    removeNoticeRenderer();
  };
}
