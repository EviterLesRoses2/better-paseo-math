import React, { useCallback, useContext, useMemo, useState } from "react";
import { Image, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { radiusV2, space } from "./theme-tokens";
import { SpokenLabelsContext, ToolbarItem } from "../ui/toolbar-button";
import { useCopy } from "../ui/use-copy";
import { useInputCapabilities } from "../ui/use-input-capabilities";
import { FadeIn } from "../ui/fade-in";
import { formatStamp } from "../ui/time";
import { contentTextProps, contentTextStyle } from "../ui/content-text";
import { TYPE } from "../ui/tokens/typography";
import type { PromptImage } from "../../shared/conversation-actions-rpc";
import { useImageFile } from "../image-file";
import { ImageViewer } from "./image-viewer";
import { unselectable } from "./selection";
import type { ExtendedThemeTokens } from "./theme-tokens";
import { selectableSurface } from "./selection";
import { selectionSurface } from "./selection-actions";
import { surfaceProps } from "./view-props";
import { bindSelectionScopeElement, selectionScopeDataSet, SelectionTranslationContext } from "../translation/selection";
import { selectionColorProps } from "./text-selection";

export interface TurnUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  contextWindowUsedTokens?: number;
  contextWindowMaxTokens?: number;
}

interface UserMessageProps {
  text: string;
  timestamp?: Date;
  /** Pasted or attached images, as anything `<Image>` accepts. */
  images?: string[];
  /** Daemon-backed attachment image descriptors read via `file.image`. */
  promptImages?: readonly PromptImage[];
  tokens: ExtendedThemeTokens;
  /** Absent until the turn reports usage, and absent entirely for turns this
   * client did not observe live — usage is not persisted on timeline items. */
  usage?: TurnUsage | null;
  /** True while the turn is still running, so the figures are still climbing. */
  pending?: boolean;
  /**
   * Drawn where the usage row goes, instead of `usage`/`pending`. The live
   * renderer passes a child that owns the agent subscription, so agent
   * updates re-render that child and never the bubble (F2, D3/D6).
   */
  footer?: React.ReactNode;
  /** `layout.compact`: the bubble may take more of a narrow column. */
  compact?: boolean;
  /** Optional host controls when the plugin edit action is unavailable. */
  actions?: React.ReactNode;
  onEdit?: () => void;
  onFork?: () => void;
}

/**
 * Token counts run to six digits. One decimal is kept through the whole
 * thousands range: rounding 94,336 to `94k` hides the movement between turns,
 * which is the only reason to watch the number.
 */
export function formatTokens(value: number): string {
  if (value < 1000) return String(value);
  // Rounding is done on integers: 97850 / 1000 is held as 97.8499…, so
  // `toFixed(1)` would report 97.8 for a value that is 97.9k.
  if (value < 1_000_000) return `${(Math.round(value / 100) / 10).toFixed(1)}k`;
  return `${(Math.round(value / 100_000) / 10).toFixed(1)}M`;
}

const IS_WEB = Platform.OS === "web";

/**
 * The user's turn, drawn as the host draws its own (S7 design spec §3.5,
 * Paseo `message.tsx` `userMessageStylesheet`): a right-aligned bubble on the
 * most raised surface, radius 16 with a 2pt tail corner at the top right,
 * 16pt padding, the text at the host's content size. No label and no icons
 * inside; colour on this surface marks agent activity, so the prompt has
 * none.
 *
 * Under the bubble, right-aligned: the turn's usage (when this client saw it
 * live), the time, and Copy, always shown: a prompt is copied to be sent
 * again, and a control that appears only under the pointer is one the reader
 * has to hunt for. A press on the usage opens the in / cached / out figures
 * in place, below that line.
 */
interface ViewingImage {
  uri: string;
  width: number | null;
  height: number | null;
  label: string;
  path?: string;
}

const MAX_PROMPT_IMAGE_WIDTH = 320;
const MAX_PROMPT_IMAGE_HEIGHT = 200;

function promptImageFrame(width: number | null, height: number | null) {
  if (width && height && width > 0 && height > 0) {
    const ratio = width / height;
    const fittedWidth = Math.min(width, MAX_PROMPT_IMAGE_WIDTH, MAX_PROMPT_IMAGE_HEIGHT * ratio);
    return {
      width: fittedWidth,
      maxWidth: "100%" as const,
      maxHeight: MAX_PROMPT_IMAGE_HEIGHT,
      aspectRatio: ratio,
    };
  }
  return {
    width: 240,
    maxWidth: "100%" as const,
    height: 160,
  };
}

function PromptImageTile({
  image,
  tokens,
  onOpen,
}: {
  image: PromptImage;
  tokens: ExtendedThemeTokens;
  onOpen(image: ViewingImage): void;
}) {
  const file = useImageFile(image.path, null);
  const label = image.fileName ?? "Attached image";
  if (file === null) {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          paddingHorizontal: space.sm,
          paddingVertical: space.xs,
          borderRadius: radiusV2.block,
          backgroundColor: tokens.v2.surface1,
        }}
      >
        <Icon name="Image" size={14} color={tokens.userTextMuted} />
        <Text numberOfLines={1} style={{ fontFamily: tokens.fontUi, fontSize: TYPE.caption.size, color: tokens.userTextMuted }}>
          {label}
        </Text>
      </View>
    );
  }
  if (!file.dataUri) {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          paddingHorizontal: space.sm,
          paddingVertical: space.xs,
          borderRadius: radiusV2.block,
          backgroundColor: tokens.v2.surface1,
        }}
      >
        <Icon name="ImageOff" size={14} color={tokens.userTextMuted} />
        <Text numberOfLines={1} style={{ fontFamily: tokens.fontUi, fontSize: TYPE.caption.size, color: tokens.userTextMuted }}>
          {file.error ? `${label} (${file.error})` : label}
        </Text>
      </View>
    );
  }
  const frame = promptImageFrame(file.width, file.height);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open ${label}`}
      onPress={() => onOpen({ uri: file.dataUri!, width: file.width, height: file.height, label, path: image.path })}
      style={({ pressed }) => [
        frame,
        {
          borderRadius: radiusV2.block,
          backgroundColor: tokens.v2.surface1,
          overflow: "hidden",
          opacity: pressed ? 0.85 : 1,
        },
        IS_WEB ? ({ cursor: "zoom-in" } as never) : null,
      ]}
    >
      <Image
        source={{ uri: file.dataUri }}
        style={{ width: "100%", height: "100%" }}
        resizeMode="contain"
        accessibilityLabel={label}
      />
    </Pressable>
  );
}

export function UserMessage({
  text,
  timestamp,
  images,
  promptImages,
  tokens,
  usage,
  pending = false,
  footer,
  compact = false,
  actions,
  onEdit,
  onFork,
}: UserMessageProps) {
  const [viewingImage, setViewingImage] = useState<ViewingImage | null>(null);
  // The shared copy path: the icon turns into a check for 1.2 s, a failure
  // is a toast, and the timer is cleared on unmount.
  const { copied, copy } = useCopy();
  const handleCopy = useCallback(() => void copy(text, { label: "Copy prompt" }), [copy, text]);
  const capabilities = useInputCapabilities(compact);
  const scope = useContext(SelectionTranslationContext);
  const scopeData = Platform.OS === "web" ? selectionScopeDataSet(scope) : null;
  const bindScope = useCallback((node: Text | null) => {
    if (!node || !scope) return;
    bindSelectionScopeElement(node, scope);
    return () => bindSelectionScopeElement(node, null);
  }, [scope]);

  const styles = useMemo(() => {
    const size = tokens.typography.content.size;
    return StyleSheet.create({
      column: {
        alignSelf: "flex-end",
        alignItems: "flex-end",
        maxWidth: compact ? "86%" : BUBBLE_MAX_DESKTOP,
        ...selectableSurface,
      },
      bubble: {
        paddingHorizontal: space.lg,
        paddingVertical: space.lg,
        borderRadius: radiusV2.bubble,
        // The square tail marks the turn's owner, matching the native stream.
        borderTopRightRadius: radiusV2.bubbleTail,
        backgroundColor: tokens.userSurface,
      },
      text: {
        fontFamily: tokens.fontUi,
        fontSize: size,
        lineHeight: Math.round(size * 1.4),
        color: tokens.userText,
      },
      imageRow: {
        marginTop: space.sm,
        gap: space.sm,
      },
      image: {
        width: "100%",
        // Tall enough to read, bounded so a screenshot cannot take over
        // the thread.
        height: 200,
        borderRadius: radiusV2.block,
        backgroundColor: tokens.v2.surface1,
      },
      // Right to left: Copy, the time, then the footer (usage), whose
      // breakdown wraps onto its own line below.
      trailing: {
        flexDirection: "row-reverse",
        flexWrap: "wrap",
        alignItems: "center",
        minHeight: TRAILING_HEIGHT,
        marginTop: space.xs,
        columnGap: space.sm,
      },
      clock: {
        fontFamily: tokens.fontUi,
        fontSize: TYPE.caption.size,
        lineHeight: TYPE.caption.lineHeight,
        fontVariant: ["tabular-nums"],
        color: tokens.userTextMuted,
        ...unselectable,
      },
      copyButton: {
        width: TRAILING_HEIGHT,
        height: TRAILING_HEIGHT,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radiusV2.chip,
      },
    });
  }, [tokens, compact]);

  const Column = IS_WEB ? View : Pressable;

  return (
    <Column
      {...selectionSurface}
      {...(IS_WEB ? null : { accessible: false, focusable: false })}
      style={styles.column}
    >
      <View style={styles.bubble}>
        {text.length > 0 ? (
          <Text ref={scopeData ? bindScope : undefined} selectable {...selectionColorProps()} {...contentTextProps()} {...(scopeData ? surfaceProps(selectionSurface, { dataSet: scopeData } as never) : {})} style={[styles.text, contentTextStyle()]}>
            {text}
          </Text>
        ) : null}
        {images?.length || promptImages?.length ? (
          <View style={[styles.imageRow, text.length === 0 ? { marginTop: 0 } : null]}>
            {images?.map((uri) => (
              <Pressable
                key={uri}
                accessibilityRole="button"
                accessibilityLabel="Open attached image"
                onPress={() => setViewingImage({ uri, width: null, height: null, label: "Attached image" })}
                style={({ pressed }) => [
                  { opacity: pressed ? 0.85 : 1 },
                  IS_WEB ? ({ cursor: "zoom-in" } as never) : null,
                ]}
              >
                <Image
                  source={{ uri }}
                  style={styles.image}
                  resizeMode="contain"
                  accessibilityLabel="Attached image"
                />
              </Pressable>
            ))}
            {promptImages?.map((image) => (
              <PromptImageTile
                key={image.id}
                image={image}
                tokens={tokens}
                onOpen={setViewingImage}
              />
            ))}
          </View>
        ) : null}
      </View>
      {viewingImage ? (
        <ImageViewer
          open
          onClose={() => setViewingImage(null)}
          uri={viewingImage.uri}
          width={viewingImage.width}
          height={viewingImage.height}
          label={viewingImage.label}
          tokens={tokens}
          path={viewingImage.path}
        />
      ) : null}
      <View style={styles.trailing}>
        <Pressable
          onPress={handleCopy}
          accessibilityRole="button"
          accessibilityLabel={copied ? "Prompt copied" : "Copy prompt"}
          hitSlop={capabilities.touch ? 10 : 4}
          style={({ pressed }) => [
            styles.copyButton,
            pressed && { backgroundColor: tokens.v2.surface2 },
          ]}
        >
          <Icon
            name={copied ? "Check" : "Copy"}
            size={COPY_ICON}
            color={copied ? tokens.success : tokens.userTextMuted}
          />
        </Pressable>
        {/* The row runs right to left: these sit just left of Copy. */}
        <SpokenLabelsContext.Provider value>
          {onEdit ? <ToolbarItem label="Edit & overwrite" tokens={tokens} onPress={onEdit} hitSlop={compact ? 10 : 4}>
            <Icon name="Pencil" size={COPY_ICON} color={tokens.userTextMuted} />
          </ToolbarItem> : null}
          {onFork ? <ToolbarItem label="Fork from here" tokens={tokens} onPress={onFork} hitSlop={compact ? 10 : 4}>
            <Icon name="GitBranch" size={COPY_ICON} color={tokens.userTextMuted} />
          </ToolbarItem> : null}
        </SpokenLabelsContext.Provider>
        {onEdit ? null : actions}
        {timestamp ? <Text style={styles.clock}>{formatStamp(timestamp)}</Text> : null}
        {footer !== undefined ? footer : <TurnUsageRow usage={usage} pending={pending} tokens={tokens} />}
      </View>
    </Column>
  );
}

/** Desktop bubble width (S7 §3.5): wide enough for a paragraph, never the whole column. */
const BUBBLE_MAX_DESKTOP = 560;
/** The line under the bubble, and its 24pt Copy. */
const TRAILING_HEIGHT = 24;
const COPY_ICON = 14;

/**
 * The turn's tokens under the prompt: "62.0k tokens" (output), and the in /
 * cached / out figures in place below it on press. Nothing until usage is
 * known; "counting…" while the turn still runs.
 */
export function TurnUsageRow({
  usage,
  pending = false,
  tokens,
}: {
  usage?: TurnUsage | null;
  pending?: boolean;
  tokens: ExtendedThemeTokens;
}) {
  const [open, setOpen] = useState(false);
  const styles = useMemo(
    () =>
      StyleSheet.create({
        summary: {
          fontFamily: tokens.fontMono,
          fontSize: TYPE.meta.size,
          lineHeight: TYPE.meta.lineHeight,
          fontVariant: ["tabular-nums"],
          color: tokens.userTextMuted,
          ...unselectable,
        },
        // Full width, so it wraps below the time and Copy.
        breakdown: {
          width: "100%",
          alignItems: "flex-end",
          marginTop: space.xs,
        },
        panel: {
          minWidth: BREAKDOWN_WIDTH,
          paddingVertical: space.xs,
          paddingHorizontal: space.md,
          borderRadius: radiusV2.block,
          backgroundColor: tokens.v2.surface1,
        },
        figureRow: {
          height: 24,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.lg,
        },
        figureLabel: {
          fontFamily: tokens.fontUi,
          fontSize: TYPE.button.size,
          color: tokens.foregroundMuted,
        },
        figureValue: {
          fontFamily: tokens.fontMono,
          fontSize: TYPE.meta.size,
          fontVariant: ["tabular-nums"],
          color: tokens.foreground,
        },
      }),
    [tokens],
  );
  if (!usage) return null;
  const output = usage.outputTokens;
  const summary =
    typeof output === "number" ? `${formatTokens(output)} tokens` : pending ? "" : "usage";
  const figures: Array<[string, number | undefined]> = [
    ["Input", usage.inputTokens],
    ["Cached", usage.cachedInputTokens],
    ["Output", usage.outputTokens],
  ];
  return (
    <>
      <Text
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={styles.summary}
      >
        {pending ? `${summary}${summary ? " · " : ""}counting…` : summary}
      </Text>
      {open ? (
        <FadeIn style={styles.breakdown}>
          <View style={styles.panel}>
            {figures.map(([label, value]) =>
              typeof value === "number" ? (
                <View key={label} style={styles.figureRow}>
                  <Text style={styles.figureLabel}>{label}</Text>
                  <Text selectable {...selectionColorProps()} style={styles.figureValue}>
                    {formatTokens(value)}
                  </Text>
                </View>
              ) : null,
            )}
          </View>
        </FadeIn>
      ) : null}
    </>
  );
}

const BREAKDOWN_WIDTH = 200;
