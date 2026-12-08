import React, { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { Platform, Pressable, ScrollView as RNScrollView, Text, View } from "react-native";
import * as pluginClient from "@getpaseo/plugin/client";
import type {
  PluginButton,
  PluginButtonContentProps,
  PluginButtonIconProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginHostProps,
  PluginText,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import * as HostUi from "@getpaseo/plugin/client/ui";
import { MAX_WORKSPACE_NOTE_LENGTH } from "../shared/workspace-notes-rpc";
import { radiusV2, useThemeTokens, type ExtendedThemeTokens } from "./components/theme-tokens";
import { selectionColorProps } from "./components/text-selection";
import { resolveLanguage } from "./i18n/settings-strings";
import { workspaceNotesStrings } from "./i18n/workspace-notes-strings";
import {
  getEnhancerPreferences,
  subscribeEnhancerPreferences,
  useEnhancerPreferences,
} from "./preferences";
import {
  closeWorkspaceNoteModal,
  installWorkspaceNotesStore,
  openWorkspaceNoteModal,
  registerObservedWorkspace,
  saveWorkspaceNote,
  useWorkspaceNote,
  useWorkspaceNoteModalRequest,
  type WorkspaceNoteModalMode,
} from "./state/workspace-notes-store";
import { useCopy } from "./ui/use-copy";
import { useHover } from "./ui/use-hover";

const { useWorkspace } = pluginClient;

type HostWorkspaceRowBadgeProps = {
  icon?: string;
  label?: string;
  tone?: "muted" | "success" | "warning" | "danger" | "info";
  accessibilityLabel?: string;
};

const HostWorkspaceRowBadge: ComponentType<HostWorkspaceRowBadgeProps> | null =
  "WorkspaceRowBadge" in HostUi && typeof HostUi.WorkspaceRowBadge === "function"
    ? (HostUi.WorkspaceRowBadge as ComponentType<HostWorkspaceRowBadgeProps>)
    : null;

const HostScrollView = (
  "ScrollView" in HostUi && typeof HostUi.ScrollView === "function"
    ? HostUi.ScrollView
    : RNScrollView
) as ComponentType<{
  style?: unknown;
  contentContainerStyle?: unknown;
  children?: React.ReactNode;
}>;

const HEADER_BUTTON_ID = "better-paseo-workspace-note";
const BADGE_ITEM_ID = "workspace-note";
const COMMAND_ITEM_ID = "omp-workspace-note";
const COMPOSER_MODAL_ID = "omp-workspace-note-dialog";
const BACKGROUND_WORKSPACES_GATE = "Update the host to use background workspaces.";
const WORKSPACE_PAGE_LIMIT = 200;

let mountedToast: ReturnType<typeof useToast> | null = null;

const NOTE_TRANSLATION_RESOURCES = {
  en: {
    title: workspaceNotesStrings.en.title,
    badgeTitle: workspaceNotesStrings.en.badgeTitle,
    commandTitle: workspaceNotesStrings.en.commandTitle,
    slashDescription: workspaceNotesStrings.en.slashDescription,
    slashHint: workspaceNotesStrings.en.slashHint,
  },
  "zh-CN": {
    title: workspaceNotesStrings.zh.title,
    badgeTitle: workspaceNotesStrings.zh.badgeTitle,
    commandTitle: workspaceNotesStrings.zh.commandTitle,
    slashDescription: workspaceNotesStrings.zh.slashDescription,
    slashHint: workspaceNotesStrings.zh.slashHint,
  },
  zh: {
    title: workspaceNotesStrings.zh.title,
    badgeTitle: workspaceNotesStrings.zh.badgeTitle,
    commandTitle: workspaceNotesStrings.zh.commandTitle,
    slashDescription: workspaceNotesStrings.zh.slashDescription,
    slashHint: workspaceNotesStrings.zh.slashHint,
  },
} as const;

type NoteLabelKey = keyof typeof NOTE_TRANSLATION_RESOURCES.en;
type DefinedTranslations = { message(key: NoteLabelKey): PluginText };
let cachedHostTranslations: DefinedTranslations | undefined;

function getHostTranslations(): DefinedTranslations | undefined {
  if ("defineTranslations" in pluginClient && typeof pluginClient.defineTranslations === "function") {
    cachedHostTranslations ??= pluginClient.defineTranslations({
      resources: NOTE_TRANSLATION_RESOURCES,
    }) as DefinedTranslations;
  }
  return cachedHostTranslations;
}

function noteContributionLabel(key: NoteLabelKey): PluginText {
  const language = getEnhancerPreferences().language;
  if (language !== "system") {
    return workspaceNotesStrings[resolveLanguage(language)][key];
  }
  return getHostTranslations()?.message(key) ?? workspaceNotesStrings.en[key];
}

function useWords() {
  return workspaceNotesStrings[resolveLanguage(useEnhancerPreferences().language)];
}

function formatUpdatedStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (sameDay) return time;
  const monthDay = `${date.getMonth() + 1}/${date.getDate()} ${time}`;
  return date.getFullYear() === now.getFullYear()
    ? monthDay
    : `${date.getFullYear()}/${monthDay}`;
}

function NoteActionButton({
  label,
  icon,
  tokens,
  onPress,
  disabled,
  primary,
  danger,
}: {
  label: string;
  icon?: string;
  tokens: ExtendedThemeTokens;
  onPress(): void;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
}) {
  const { hovered, hoverProps } = useHover();
  const borderColor = primary
    ? tokens.accent
    : danger
      ? tokens.danger
      : tokens.v2.border;
  const backgroundColor = primary
    ? tokens.accent
    : hovered
      ? tokens.surface2
      : tokens.surface1;
  const color = primary
    ? tokens.accentForeground
    : danger
      ? tokens.danger
      : tokens.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        minHeight: 36,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: radiusV2.block,
        borderWidth: 1,
        borderColor,
        backgroundColor,
        opacity: disabled ? 0.5 : pressed ? 0.8 : 1,
      })}
    >
      {icon ? <Icon name={icon} size={14} color={color} /> : null}
      <Text style={{ fontFamily: tokens.fontUi, fontSize: 13, fontWeight: primary ? "600" : "500", color }}>
        {label}
      </Text>
    </Pressable>
  );
}

function WorkspaceNoteEditorBody({
  workspaceId,
  theme,
  layout,
  initialMode,
  inPopover = false,
  onClose,
}: {
  workspaceId: string;
  theme: PluginHostProps["theme"];
  layout: PluginHostProps["layout"];
  initialMode?: WorkspaceNoteModalMode;
  inPopover?: boolean;
  onClose(): void;
}) {
  const words = useWords();
  const toast = useToast();
  const { copied, copy } = useCopy();
  const preferences = useEnhancerPreferences();
  const tokens = useThemeTokens(theme, preferences, layout.platform);
  const note = useWorkspaceNote(workspaceId);
  const workspaceTitle = useWorkspace(
    workspaceId,
    (workspace) => workspace.title?.trim() || workspace.name || "",
  ) ?? "";

  const [mode, setMode] = useState<WorkspaceNoteModalMode>(() =>
    initialMode ?? (note ? "view" : "edit"),
  );
  const [draft, setDraft] = useState(note?.text ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hydratedRef = useRef(Boolean(note));

  useEffect(() => {
    hydratedRef.current = Boolean(note);
    setMode(initialMode ?? (note ? "view" : "edit"));
    setDraft(note?.text ?? "");
    setError(null);
  }, [workspaceId, initialMode]);

  useEffect(() => {
    if (!hydratedRef.current && note && draft === "") {
      hydratedRef.current = true;
      setDraft(note.text);
      if (initialMode === undefined) setMode("view");
      return;
    }
    if (mode === "view" && !note && initialMode === undefined) {
      setMode("edit");
      setDraft("");
    } else if (mode === "view" && note) {
      setDraft(note.text);
    }
  }, [note, mode, initialMode, draft]);

  const trimmedDraft = draft.trim();
  const stamp = note ? formatUpdatedStamp(note.updatedAt) : "";

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await saveWorkspaceNote(workspaceId, draft);
      toast.show(result.note ? words.savedToast : words.deletedToast, { variant: "success" });
      if (result.note) {
        setDraft(result.note.text);
        setMode("view");
      } else {
        onClose();
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : words.saveFailed);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await saveWorkspaceNote(workspaceId, "");
      toast.show(words.deletedToast, { variant: "success" });
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : words.saveFailed);
    } finally {
      setSaving(false);
    }
  };

  const handleEdit = () => {
    setDraft(note?.text ?? "");
    setError(null);
    setMode("edit");
  };

  const handleCancel = () => {
    if (saving) return;
    setError(null);
    if (note && mode === "edit" && initialMode !== "edit") {
      setDraft(note.text);
      setMode("view");
      return;
    }
    onClose();
  };

  const header = inPopover ? (
    <View style={{ gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="StickyNote" size={15} color={tokens.accent} />
        <Text
          numberOfLines={1}
          style={{ fontFamily: tokens.fontUi, fontSize: 14, fontWeight: "600", color: tokens.foreground, flex: 1 }}
        >
          {words.title}
        </Text>
      </View>
      {workspaceTitle ? (
        <Text numberOfLines={1} style={{ fontFamily: tokens.fontUi, fontSize: 12, color: tokens.foregroundMuted }}>
          {workspaceTitle}
        </Text>
      ) : null}
    </View>
  ) : workspaceTitle ? (
    <Text numberOfLines={2} style={{ fontFamily: tokens.fontUi, fontSize: 13, color: tokens.foregroundMuted }}>
      {workspaceTitle}
    </Text>
  ) : null;

  const content =
    mode === "view" ? (
      <View style={{ gap: 8 }}>
        <View
          style={{
            backgroundColor: tokens.surface1,
            borderColor: tokens.v2.border,
            borderWidth: 1,
            borderRadius: radiusV2.block,
            padding: 12,
          }}
        >
          {note ? (
            <Text selectable {...selectionColorProps()} style={{ fontFamily: tokens.fontUi, fontSize: 14, lineHeight: 20, color: tokens.foreground }}>
              {note.text}
            </Text>
          ) : (
            <Text style={{ fontFamily: tokens.fontUi, fontSize: 13, color: tokens.foregroundMuted }}>
              {words.empty}
            </Text>
          )}
        </View>
        {stamp ? (
          <Text style={{ fontFamily: tokens.fontUi, fontSize: 11, color: tokens.foregroundMuted }}>
            {words.updatedAt(stamp)}
          </Text>
        ) : null}
      </View>
    ) : (
      <View style={{ gap: 6 }}>
        <TextInput
          accessibilityLabel={words.title}
          editable={!saving}
          multiline
          autoFocus
          maxLength={MAX_WORKSPACE_NOTE_LENGTH}
          value={draft}
          onChangeText={setDraft}
          placeholder={words.placeholder}
          placeholderTextColor={tokens.foregroundMuted}
          style={{
            color: tokens.foreground,
            backgroundColor: tokens.surface1,
            borderColor: tokens.v2.border,
            borderWidth: 1,
            borderRadius: radiusV2.block,
            fontFamily: tokens.fontUi,
            fontSize: 14,
            lineHeight: 20,
            minHeight: inPopover ? 108 : 136,
            padding: 10,
            textAlignVertical: "top",
          }}
        />
      </View>
    );

  const errorBanner = error ? (
    <Text accessibilityRole="alert" style={{ color: tokens.danger, fontFamily: tokens.fontUi, fontSize: 12 }}>
      {error}
    </Text>
  ) : null;

  const footer = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
      {mode === "view" ? (
        <>
          {note ? (
            <NoteActionButton
              label={words.delete}
              icon="Trash2"
              tokens={tokens}
              danger
              disabled={saving}
              onPress={() => void handleDelete()}
            />
          ) : null}
          {note ? (
            <NoteActionButton
              label={copied ? words.copied : words.copy}
              icon={copied ? "Check" : "Copy"}
              tokens={tokens}
              disabled={saving}
              onPress={() => void copy(note.text)}
            />
          ) : null}
          <NoteActionButton
            label={note ? words.edit : words.addNote}
            icon="Pencil"
            tokens={tokens}
            primary
            disabled={saving}
            onPress={handleEdit}
          />
        </>
      ) : (
        <>
          <NoteActionButton
            label={words.cancel}
            tokens={tokens}
            disabled={saving}
            onPress={handleCancel}
          />
          <NoteActionButton
            label={saving ? words.saving : words.save}
            icon="Check"
            tokens={tokens}
            primary
            disabled={saving || (!note && !trimmedDraft)}
            onPress={() => void handleSave()}
          />
        </>
      )}
    </View>
  );

  if (inPopover) {
    return (
      <View style={{ flex: 1, minHeight: 0, padding: layout.compact ? 16 : 14, gap: 10 }}>
        {header}
        <HostScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 8 }}>
          {content}
          {errorBanner}
        </HostScrollView>
        {footer}
      </View>
    );
  }

  return (
    <View style={{ gap: 12 }}>
      {header}
      {content}
      {errorBanner}
      {footer}
    </View>
  );
}

function WorkspaceNoteModal({
  workspaceId,
  mode,
  theme,
  layout,
  close,
}: {
  workspaceId: string;
  mode?: WorkspaceNoteModalMode;
  theme: PluginHostProps["theme"];
  layout: PluginHostProps["layout"];
  close(): void;
}) {
  const words = useWords();
  const tokens = useThemeTokens(theme, useEnhancerPreferences(), layout.platform);
  return (
    <Modal
      title={words.title}
      icon={<Icon name="StickyNote" size={18} color={tokens.accent} />}
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Modal.Content style={{ backgroundColor: tokens.surface0 }} contentContainerStyle={{ gap: 12, padding: 20 }}>
        <WorkspaceNoteEditorBody
          workspaceId={workspaceId}
          theme={theme}
          layout={layout}
          initialMode={mode}
          onClose={close}
        />
      </Modal.Content>
    </Modal>
  );
}

function WorkspaceNoteModalHost({
  theme,
  layout,
}: Pick<PluginHostProps, "theme" | "layout">) {
  const toast = useToast();
  useEffect(() => {
    mountedToast = toast;
  }, [toast]);
  const request = useWorkspaceNoteModalRequest();
  if (!request) return null;
  return (
    <WorkspaceNoteModal
      workspaceId={request.workspaceId}
      mode={request.mode}
      theme={theme}
      layout={layout}
      close={() => closeWorkspaceNoteModal(request)}
    />
  );
}

function WorkspaceNoteHeaderIcon({
  size,
  color,
  theme,
  workspaceId,
}: PluginButtonIconProps) {
  const note = useWorkspaceNote(workspaceId);
  const iconColor = note ? theme.colors.accent : color;
  return (
    <View style={{ position: "relative" }}>
      <Icon name="StickyNote" size={size} color={iconColor} />
      {note ? (
        <View
          style={{
            position: "absolute",
            top: -1,
            right: -2,
            width: 5,
            height: 5,
            borderRadius: 3,
            backgroundColor: theme.colors.accent,
          }}
        />
      ) : null}
    </View>
  );
}

function WorkspaceNotePopover(props: PluginButtonContentProps) {
  return (
    <WorkspaceNoteEditorBody
      workspaceId={props.workspaceId}
      theme={props.theme}
      layout={props.layout}
      inPopover
      onClose={props.close}
    />
  );
}

export function WorkspaceNoteRowBadge({
  workspaceId,
  theme,
  layout,
}: PluginWorkspaceRowBadgeItemProps) {
  const words = useWords();
  const note = useWorkspaceNote(workspaceId);
  const { hovered, hoverProps } = useHover();

  useEffect(() => {
    registerObservedWorkspace(workspaceId);
  }, [workspaceId]);

  const preview = useMemo(() => {
    if (!note) return "";
    const firstLine = note.text.split(/\r?\n/, 1)[0] ?? "";
    return firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
  }, [note]);

  const modalHost = <WorkspaceNoteModalHost theme={theme} layout={layout} />;

  if (!note) return modalHost;

  const accessibilityLabel = preview ? `${words.viewNote}: ${preview}` : words.viewNote;

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        hitSlop={4}
        {...hoverProps}
        onPressIn={(event) => {
          (event as { stopPropagation?: () => void } | undefined)?.stopPropagation?.();
        }}
        onPress={(event) => {
          (event as { stopPropagation?: () => void } | undefined)?.stopPropagation?.();
          openWorkspaceNoteModal(workspaceId, "view");
        }}
        style={({ pressed }) => [
          {
            marginLeft: "auto",
            flexShrink: 0,
            paddingHorizontal: 3,
            paddingVertical: 1,
            borderRadius: 4,
            opacity: pressed ? 0.72 : 1,
            backgroundColor: pressed || hovered ? theme.colors.surface2 : "transparent",
          },
          Platform.OS === "web" ? ({ cursor: "pointer" } as never) : null,
        ]}
      >
        {HostWorkspaceRowBadge ? (
          <HostWorkspaceRowBadge icon="StickyNote" tone="info" accessibilityLabel={accessibilityLabel} />
        ) : (
          <Icon name="StickyNote" size={12} color={theme.colors.accent} />
        )}
      </Pressable>
      {modalHost}
    </>
  );
}

function WorkspaceNoteComposerModalHost({ theme, layout }: PluginHostProps) {
  return <WorkspaceNoteModalHost theme={theme} layout={layout} />;
}

function buildHeaderButtonDescriptor(): PluginButton<PluginText> {
  return {
    title: noteContributionLabel("title"),
    icon: WorkspaceNoteHeaderIcon,
    behavior: {
      kind: "popover",
      Content: WorkspaceNotePopover,
    },
  };
}

export function contributeWorkspaceNotes(client: PluginClientContext): () => void {
  const hasBadge = typeof client.addWorkspaceRowBadgeItem === "function";
  const hasHeader = typeof client.addHeaderButton === "function";
  const headerButtons = new Map<string, PluginButtonRegistration<PluginText>>();
  let disposed = false;

  const ensureHeaderButton = (workspaceId: string) => {
    if (disposed || !hasHeader || !workspaceId || headerButtons.has(workspaceId)) return;
    try {
      headerButtons.set(
        workspaceId,
        client.addHeaderButton({
          id: HEADER_BUTTON_ID,
          workspaceId,
          button: buildHeaderButtonDescriptor(),
        }),
      );
    } catch {
      // Ignore if host rejects a transient or archived workspace id.
    }
  };

  const removeHeaderButton = (workspaceId: string) => {
    const registration = headerButtons.get(workspaceId);
    if (!registration) return;
    headerButtons.delete(workspaceId);
    if (typeof registration.remove === "function") registration.remove();
  };

  const cleanupStore = installWorkspaceNotesStore(client, {
    eager: hasBadge || hasHeader,
    onObserveWorkspace: ensureHeaderButton,
  });

  const removers: Array<(() => void) | undefined> = [];

  if (hasBadge) {
    removers.push(
      client.addWorkspaceRowBadgeItem({
        id: BADGE_ITEM_ID,
        title: noteContributionLabel("badgeTitle"),
        icon: "StickyNote",
        Component: WorkspaceNoteRowBadge,
      }),
    );
  }

  let currentLanguage = getEnhancerPreferences().language;
  if (hasHeader) {
    removers.push(
      subscribeEnhancerPreferences(() => {
        const nextLanguage = getEnhancerPreferences().language;
        if (nextLanguage === currentLanguage) return;
        currentLanguage = nextLanguage;
        const descriptor = buildHeaderButtonDescriptor();
        for (const registration of headerButtons.values()) {
          if (typeof registration.update === "function") registration.update(descriptor);
        }
      }),
    );
  }

  if (hasHeader && typeof client.paseo?.workspaces?.list === "function") {
    let releaseWorkspaces: (() => void) | null = null;
    const openWorkspaces = async (includeBackgroundFilter: boolean) => {
      const result = await client.paseo.workspaces.list({
        filter: includeBackgroundFilter ? { includeBackground: false } : {},
        page: { limit: WORKSPACE_PAGE_LIMIT },
        subscribe: {},
      });
      const subscription = result.subscription;
      if (disposed) {
        await subscription?.release();
        return;
      }
      for (const entry of result.entries) {
        if (!entry.background) ensureHeaderButton(entry.id);
      }
      const unobserve = subscription?.subscribe({
        snapshot: (snapshot) => {
          for (const entry of snapshot.entries) {
            if (!entry.background) ensureHeaderButton(entry.id);
          }
        },
        update: (message) => {
          if (message.type !== "workspace_update") return;
          if (message.payload.kind === "upsert") {
            if (!message.payload.workspace.background) {
              ensureHeaderButton(message.payload.workspace.id);
            }
          } else if (message.payload.kind === "remove") {
            removeHeaderButton(message.payload.id);
          }
        },
        error: () => {},
      });
      releaseWorkspaces = () => {
        unobserve?.();
        void subscription?.release().catch(() => {});
      };
    };

    void openWorkspaces(true).catch((caught: unknown) => {
      if (disposed) return;
      if ((caught instanceof Error ? caught.message : String(caught)) !== BACKGROUND_WORKSPACES_GATE) {
        return;
      }
      void openWorkspaces(false).catch(() => {});
    });

    removers.push(() => {
      releaseWorkspaces?.();
      releaseWorkspaces = null;
    });
  }

  if (typeof client.addComposerItem === "function") {
    removers.push(
      client.addComposerItem({
        id: COMPOSER_MODAL_ID,
        Component: WorkspaceNoteComposerModalHost,
      }),
    );
  }

  if (typeof client.addCommandCenterItem === "function") {
    removers.push(
      client.addCommandCenterItem({
        id: COMMAND_ITEM_ID,
        context: "workspace",
        title: noteContributionLabel("commandTitle"),
        icon: "StickyNote",
        keywords: ["note", "memo", "summary", "备注", "笔记", "总结"],
        onSelect: ({ workspace }) => {
          openWorkspaceNoteModal(workspace.id);
        },
      }),
    );
  }

  if (typeof client.addSlashCommand === "function") {
    removers.push(
      client.addSlashCommand({
        name: "note",
        context: "workspace",
        description: noteContributionLabel("slashDescription"),
        argumentHint: noteContributionLabel("slashHint"),
        async onSubmit(context) {
          const text = context.args.trim();
          if (text) {
            await saveWorkspaceNote(context.workspace.id, text, context.rpc);
            const words = workspaceNotesStrings[resolveLanguage(getEnhancerPreferences().language)];
            mountedToast?.show(words.savedToast, { variant: "success" });
            return;
          }
          openWorkspaceNoteModal(context.workspace.id);
        },
      }),
    );
  }

  return () => {
    disposed = true;
    mountedToast = null;
    for (let index = removers.length - 1; index >= 0; index -= 1) {
      removers[index]?.();
    }
    for (const registration of headerButtons.values()) {
      if (typeof registration.remove === "function") registration.remove();
    }
    headerButtons.clear();
    cleanupStore();
  };
}
