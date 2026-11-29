import React from "react";
import type { ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaseoAgentTimelineEvent, PaseoAgentTimelineHandle } from "@getpaseo/client";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import type { TimelineEntry } from "./helpers/turn-timeline";
import "./helpers/quiet-renderer";

const mockPaseo = vi.hoisted(() => ({
  agents: {
    ref: () => ({
      timeline: {
        refetch: async () => ({ entries: [], hasOlder: false, hasNewer: false, epoch: 0, agent: null }),
        subscribe: () => Object.assign(() => {}, { ready: Promise.resolve(), subscriptionId: "s", release: async () => {} }),
      },
    }),
  },
}));

vi.mock("react-native", () => import("./helpers/rn-mock"));
vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: () => undefined,
  useWorkspace: () => undefined,
  useRpc: () => () => Promise.resolve(null),
  usePaseo: () => mockPaseo,
  useSettings: () => ({ data: undefined, status: "loading" }),
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const rn = await import("./helpers/rn-mock");
  return {
    Icon: (props: Record<string, unknown>) => React.createElement("Icon", props),
    TextInput: rn.TextInput,
    ScrollView: rn.ScrollView,
    FlatList: rn.ScrollView,
    copyText: async () => {},
    useToast: () => ({ show() {}, error() {} }),
  };
});
vi.mock("../../client/state/home-directory", () => ({ useHomeDirectory: () => "/home/test" }));
vi.mock("../../client/state/preference-sync-slot", () => ({ PreferenceSyncSlot: () => null }));
vi.mock("../../client/components/hub-live", () => ({ TimelineTailHub: () => null }));
vi.mock("../../client/components/selection-actions", () => ({ useSelectionActions: () => {}, selectionSurface: {} }));
vi.mock("../../client/components/tool-callouts", () => ({
  ToolCallout: (props: Record<string, unknown>) => React.createElement("ToolCallout", props),
  FileEditsPreview: () => null,
}));
vi.mock("../../client/components/task-list", () => ({
  TaskList: (props: Record<string, unknown>) => React.createElement("TaskList", props),
  TaskListPanel: () => null,
  useTaskListPanel: () => ({ open: false, close() {} }),
}));
vi.mock("../../client/components/task-activity-row", () => ({
  TaskActivityRow: (props: Record<string, unknown>) => React.createElement("TaskActivityRow", props),
}));

const { default: TestRenderer, act } = await import("react-test-renderer");
const { StyleSheet } = await import("react-native");
const {
  collectTurnWork,
  extractCompletedReasoningBrief,
  extractReasoningBrief,
  splitTurns,
  workSignature,
} = await import("../../client/state/turn-work");
const { createTurnFooterStore } = await import("../../client/state/turn-footers");
const { TurnWorkCard } = await import("../../client/components/turn-work-card");
const { buildThemeTokens } = await import("../../client/components/theme-tokens");
const { DEFAULT_PREFERENCES, parsePreferences, updateEnhancerPreferences } = await import("../../client/preferences");
const { todoTaskStatus } = await import("../../client/state/todo-timeline");
const { todoTaskListData } = await import("../../client/components/todo-task-list-data");
const { antigravityTodoItems } = await import("../../client/tools/activity");
const { showToolAtLevel } = await import("../../client/tools/timeline-level");
const { classifyTool } = await import("../../client/tools/classify");
const { mcpServiceIcon } = await import("../../client/tools/mcp-service-icon");
const { foldedFilePath, foldedWorkVerb, foldsIntoFileCard } = await import("../../client/tools/standard-fold");
const { LiveTodoRenderer, LiveToolCallRenderer } = await import("../../client/live-renderers");
const { resetTimelineTailsForTests } = await import("../../client/timeline-tail");
const { timelineEntry: entry, timelinePage: page } = await import("./helpers/turn-timeline");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tokens = buildThemeTokens({
  surface0: "#ffffff",
  surface1: "#f5f5f5",
  surface2: "#e8e8e8",
  border: "#dddddd",
  foreground: "#111111",
  foregroundMuted: "#666666",
  accent: "#2563eb",
  accentForeground: "#ffffff",
  statusSuccess: "#16a34a",
  statusWarning: "#d97706",
  statusDanger: "#dc2626",
});

const frame = {
  host: { id: "local", label: "Local" },
  theme: {
    colors: {
      surface0: "#ffffff",
      surface1: "#f5f5f5",
      surface2: "#e8e8e8",
      border: "#dddddd",
      foreground: "#111111",
      foregroundMuted: "#666666",
      accent: "#2563eb",
      accentForeground: "#ffffff",
      statusSuccess: "#16a34a",
      statusWarning: "#d97706",
      statusDanger: "#dc2626",
    },
  },
  layout: { compact: false, platform: "web" as const },
};

const prompt = (seq: number, turnId?: string) => entry({ type: "user_message", text: "prompt", messageId: `m${seq}` }, seq, seq * 1000, turnId);
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function setupStore(entries: TimelineEntry[]) {
  let handler: Parameters<PaseoAgentTimelineHandle["subscribe"]>[0] | null = null;
  const release = Object.assign(vi.fn(), { ready: Promise.resolve(), subscriptionId: "s", release: async () => {} });
  const refetch = vi.fn<PaseoAgentTimelineHandle["refetch"]>().mockImplementation(async () => page(entries));
  const subscribe = vi.fn<PaseoAgentTimelineHandle["subscribe"]>().mockImplementation((next) => { handler = next; return release; });
  const store = createTurnFooterStore(() => ({ refetch, subscribe }));
  const emit = (event: PaseoAgentTimelineEvent["event"]) => handler?.({ agentId: "agy-agent", event } as PaseoAgentTimelineEvent);
  return { store, emit };
}

beforeEach(() => {
  resetTimelineTailsForTests();
  updateEnhancerPreferences({ language: "zh", liveReasoningBrief: true, timelineLevel: "standard", assistantMarkdown: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Antigravity live reasoning brief", () => {
  it("defaults liveReasoningBrief to true and validates overrides", () => {
    expect(DEFAULT_PREFERENCES.liveReasoningBrief).toBe(true);
    expect(parsePreferences({}).liveReasoningBrief).toBe(true);
    expect(parsePreferences({ liveReasoningBrief: false }).liveReasoningBrief).toBe(false);
    expect(parsePreferences({ liveReasoningBrief: "no" }).liveReasoningBrief).toBe(true);
  });

  it("extracts the latest paragraph heading/first line and strips markdown", () => {
    const text = [
      "**Inspecting repository**\n\nOpening initial files.",
      "",
      "### **检查 Antigravity 协议字段**\n\nComparing `tool-calls.ts` and `classify.ts`.",
    ].join("\n");
    expect(extractReasoningBrief(text)).toBe("检查 Antigravity 协议字段");
    expect(extractReasoningBrief("   \n\n  ")).toBeNull();
    expect(extractReasoningBrief(`> - ${"a".repeat(160)}`, 20)).toBe(`${"a".repeat(19)}…`);
  });

  it("holds back notifications on mid-token fragments until headings or lines settle", () => {
    expect(extractCompletedReasoningBrief("**Step 1")).toBeNull();
    expect(extractCompletedReasoningBrief("**Step 1**")).toBe("Step 1");
    expect(extractCompletedReasoningBrief("**Step 1**\nBody text\n\n**Step 2")).toBe("Step 1");
    expect(extractCompletedReasoningBrief("**Step 1**\nBody text\n\n**Step 2**\nChecking details")).toBe("Step 2");
  });

  it("surfaces live reasoning brief before the first tool call and avoids notification spam", async () => {
    const { store, emit } = setupStore([prompt(1, "t1")]);
    store.setRunning(true);
    const stop = store.retainLive();
    await flush();

    const notified = vi.fn();
    const unsub = store.subscribeWork({ kind: "live" }, notified);
    expect(store.work({ kind: "live" }, () => true)).toBeNull();

    const chunk = (text: string) =>
      emit({ type: "timeline", provider: "antigravity", item: { type: "reasoning", text }, turnId: "t1" } as PaseoAgentTimelineEvent["event"]);

    chunk("**Inspecting workspace");
    expect(notified).toHaveBeenCalledTimes(1);
    // Mid-heading continuation stays quiet until heading closes.
    chunk(" layout");
    expect(notified).toHaveBeenCalledTimes(1);
    chunk("**\n\n");
    expect(notified).toHaveBeenCalledTimes(2);
    expect(store.work({ kind: "live" }, () => true)).toMatchObject({
      running: true,
      thinking: true,
      thought: "Inspecting workspace layout",
    });

    // Body prose without a new paragraph does not trigger extra notifications.
    chunk("Reading build files.");
    expect(notified).toHaveBeenCalledTimes(2);

    // A new paragraph heading updates thought in-place and notifies once.
    chunk("\n\n**Preparing fix plan**\n");
    expect(notified).toHaveBeenCalledTimes(3);
    const prevWork = store.work({ kind: "live" }, () => true)!;
    expect(prevWork.thought).toBe("Preparing fix plan");

    // Once assistant message streams without tool calls, live thinking work clears.
    emit({
      type: "timeline",
      provider: "antigravity",
      item: { type: "assistant_message", text: "Here is the answer." },
      turnId: "t1",
    } as PaseoAgentTimelineEvent["event"]);
    expect(store.work({ kind: "live" }, () => true)).toBeNull();
    expect(workSignature(prevWork)).not.toBe(workSignature(null));

    unsub();
    stop();
  });

  it("picks up trailing reasoning after reconnecting mid-thought", async () => {
    const entries = [
      prompt(1, "t1"),
      entry({ type: "reasoning", text: "**Analyzing MCP calls**\n\nChecking tool names." }, 2, 2000, "t1"),
    ];
    const { store } = setupStore(entries);
    store.setRunning(true);
    const stop = store.retainLive();
    await flush();

    expect(store.work({ kind: "live" }, () => true)).toMatchObject({
      running: true,
      thinking: true,
      thought: "Analyzing MCP calls",
    });
    stop();
  });

  it("renders thinking brief in UI font (not monospace), honors the setting toggle, and prioritizes running tools", () => {
    const entries = [prompt(1, "t1"), entry({ type: "reasoning", text: "**梳理任务步骤**\n正在检查细节" }, 2, 2000, "t1")];
    const span = splitTurns(entries, { running: true, activeTurnId: null, fromStart: true })[0]!;
    const thinkingWork = collectTurnWork(entries, span, "live", undefined, true, "**梳理任务步骤**\n正在检查细节");
    const store = createTurnFooterStore(() => ({ refetch: vi.fn(), subscribe: vi.fn() }));

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <TurnWorkCard agentId="agy" at={10000} work={thinkingWork} store={store} tokens={tokens} compact={false} />,
      );
    });

    const texts = () =>
      renderer.root.findAll((node) => (node.type as unknown) === "Text").map((node) => node.children.join(""));
    expect(texts()).toEqual(["正在思考", "梳理任务步骤"]);
    const briefNode = renderer.root.findAll((node) => (node.type as unknown) === "Text" && node.children.join("") === "梳理任务步骤")[0]!;
    expect(StyleSheet.flatten(briefNode.props.style).fontFamily).toBe(tokens.fontUi);
    expect(briefNode.props.dataSet).toBeUndefined();

    // Toggling off hides the brief text while keeping "正在思考".
    act(() => {
      updateEnhancerPreferences({ liveReasoningBrief: false });
    });
    expect(texts()).toEqual(["正在思考"]);

    // Active tool call takes priority over thinking brief.
    act(() => {
      updateEnhancerPreferences({ liveReasoningBrief: true });
      renderer.update(
        <TurnWorkCard
          agentId="agy"
          at={10000}
          work={{ ...thinkingWork, current: { callId: "cmd1", verb: "command", target: "npm test" } }}
          store={store}
          tokens={tokens}
          compact={false}
        />,
      );
    });
    expect(texts()).toEqual(["正在运行命令", "npm test"]);
    const cmdNode = renderer.root.findAll((node) => (node.type as unknown) === "Text" && node.children.join("") === "npm test")[0]!;
    expect(StyleSheet.flatten(cmdNode.props.style).fontFamily).toBe(tokens.fontMono);
    act(() => renderer.unmount());
  });
});

describe("Antigravity todos (plan + update_steps)", () => {
  it("maps done -> completed and failed -> blocked", () => {
    expect(todoTaskStatus({ text: "A", status: "done" })).toBe("completed");
    expect(todoTaskStatus({ text: "B", status: "in_progress" })).toBe("in_progress");
    expect(todoTaskStatus({ text: "C", status: "pending" })).toBe("pending");
    expect(
      todoTaskListData([
        { text: "Step 1", status: "done" },
        { text: "Step 2", status: "failed" },
        { text: "Step 3", status: "in_progress" },
      ]).tasks.map((task) => task.status),
    ).toEqual(["completed", "blocked", "in_progress"]);
  });

  it("parses update_steps payloads and plain_text/other fallbacks cleanly", () => {
    const items = antigravityTodoItems("update_steps", {
      type: "unknown",
      input: {
        steps: [
          { title: "Inspect repo", status: "done" },
          { title: "Patch runtime", status: "in_progress" },
          { title: "Run tests", status: "pending" },
          { title: "Optional cleanup", status: "skipped" },
        ],
      },
    });
    expect(items).toEqual([
      { text: "Inspect repo", status: "completed", completed: true },
      { text: "Patch runtime", status: "in_progress", completed: false },
      { text: "Run tests", status: "pending", completed: false },
      { text: "Optional cleanup", status: "skipped", completed: false },
    ]);

    expect(antigravityTodoItems("other", {
      type: "plain_text",
      label: "update_steps",
      text: JSON.stringify({ steps: [{ title: "Verify", status: "done" }] }),
    })).toEqual([{ text: "Verify", status: "completed", completed: true }]);

    expect(antigravityTodoItems("update_steps", { type: "unknown", input: { steps: [] } })).toBeNull();
  });

  it("shows update_steps, invoke_subagent, and mcp_paseo_send_agent_prompt at standard timeline level", () => {
    const updateStepsItem = {
      type: "tool_call",
      name: "update_steps",
      callId: "u1",
      status: "running",
      error: null,
      detail: { type: "unknown", input: { steps: [{ title: "Step 1", status: "in_progress" }] } },
    } as ToolCallTimelineItem;
    expect(showToolAtLevel(updateStepsItem, "simple")).toBe(false);
    expect(showToolAtLevel(updateStepsItem, "standard", true)).toBe(true);
    expect(showToolAtLevel(updateStepsItem, "detailed")).toBe(true);

    const subagentItem = {
      type: "tool_call",
      name: "invoke_subagent",
      callId: "sa1",
      status: "running",
      error: null,
      detail: { type: "unknown", input: { TypeName: "research", Role: "Codebase Search", Prompt: "Find todos" } },
    } as ToolCallTimelineItem;
    expect(showToolAtLevel(subagentItem, "standard", true)).toBe(true);

    const paseoSendItem = {
      type: "tool_call",
      name: "mcp_paseo_send_agent_prompt",
      callId: "p1",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: { agentId: "a1", prompt: "go" }, output: null },
    } as ToolCallTimelineItem;
    expect(showToolAtLevel(paseoSendItem, "standard", true)).toBe(true);
  });

  it("renders standalone update_steps as TaskList and deduplicates when ACP plan is also mounted", () => {
    const updateStepsProps: PluginTimelineItemProps<{
      name: string; status: string; detail?: Record<string, unknown>; callId?: string; phase?: string;
    }> = {
      ...(frame as unknown as Omit<PluginTimelineItemProps<never>, "agentId" | "timestamp" | "item">),
      agentId: "agy-todo-agent",
      timestamp: new Date(10_000),
      item: {
        type: "plugin",
        kind: "omp-tool-call",
        version: 1,
        data: {
          name: "update_steps",
          callId: "u1",
          status: "running",
          phase: "streaming",
          detail: {
            type: "unknown",
            input: {
              steps: [
                { title: "Merge upstream", status: "done" },
                { title: "Run verification", status: "in_progress" },
              ],
            },
          },
        },
      },
    };

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<LiveToolCallRenderer {...updateStepsProps} />);
    });
    const standalone = renderer.root.findAll((node) => (node.type as unknown) === "TaskList");
    expect(standalone).toHaveLength(1);
    expect(standalone[0]!.props.data.tasks.map((task: { title: string; status: string }) => [task.title, task.status])).toEqual([
      ["Merge upstream", "completed"],
      ["Run verification", "in_progress"],
    ]);

    // When ACP plan emits a matching todo item within 3 seconds, only one checklist draws.
    const planProps: PluginTimelineItemProps<{ items: Array<Record<string, unknown>>; phase?: string }> = {
      ...(frame as unknown as Omit<PluginTimelineItemProps<never>, "agentId" | "timestamp" | "item">),
      agentId: "agy-todo-agent",
      timestamp: new Date(10_500),
      item: {
        type: "plugin",
        kind: "omp-todo",
        version: 1,
        data: {
          items: [
            { text: "Merge upstream", status: "completed" },
            { text: "Run verification", status: "in_progress" },
          ],
          phase: "complete",
        },
      },
    };
    act(() => {
      renderer.update(
        <>
          <LiveTodoRenderer {...planProps} />
          <LiveToolCallRenderer {...updateStepsProps} />
        </>,
      );
    });
    expect(renderer.root.findAll((node) => (node.type as unknown) === "TaskList")).toHaveLength(1);
    act(() => renderer.unmount());
  });
});

describe("Antigravity tools, MCP & folding", () => {
  it("classifies Antigravity MCP variants and keeps non-MCP dotted text unknown", () => {
    expect(classifyTool({
      name: "mcp_paseo_send_agent_prompt",
      status: "completed",
      detail: { type: "unknown", input: { agentId: "a1", prompt: "hi", toolSummary: "Send prompt" }, output: null },
    })).toMatchObject({ tool: "paseo", paseo: { tool: "send_agent_prompt" } });

    expect(classifyTool({
      name: "mcp_paseo_get_agent_status",
      status: "completed",
      detail: { type: "unknown", input: { agentId: "a1" }, output: { status: "idle" } },
    })).toMatchObject({ tool: "paseo" });

    expect(classifyTool({
      name: "paseo.list_hosts",
      status: "completed",
      detail: { type: "unknown", input: {}, output: "local" },
    })).toMatchObject({ tool: "mcp", mcp: { server: "paseo", tool: "list_hosts" } });

    expect(classifyTool({
      name: "notion.notion-search",
      status: "completed",
      detail: { type: "unknown", input: { query: "notes" }, output: "2 matches found" },
    })).toMatchObject({ tool: "mcp", mcp: { server: "notion", tool: "notion-search" } });

    expect(classifyTool({
      name: "mcp_apple-calendar_list_events",
      status: "running",
      detail: { type: "unknown", input: null, output: null },
    })).toMatchObject({ tool: "mcp", mcp: { server: "apple-calendar", tool: "list_events" } });
    expect(mcpServiceIcon("apple-calendar", "list_events")).toBe("Calendar");

    expect(classifyTool({
      name: "call_mcp_tool",
      status: "completed",
      detail: {
        type: "unknown",
        input: { ServerName: "email-mcp", ToolName: "list_emails", Arguments: { limit: 10 } },
        output: { emails: [] },
      },
    })).toMatchObject({ tool: "mcp", mcp: { server: "email-mcp", tool: "list_emails", arguments: { limit: 10 } } });
    expect(mcpServiceIcon("email-mcp", "list_emails")).toBe("Mail");

    // Existing negative case: random dotted text output stays unknown.
    expect(classifyTool({
      name: "foo.bar",
      status: "completed",
      detail: { type: "unknown", input: {}, output: "done" },
    }).tool).toBe("unknown");
  });

  it("classifies and folds Antigravity native and activity tools", () => {
    expect(classifyTool({
      name: "run_command",
      status: "completed",
      detail: { type: "unknown", input: { CommandLine: "npm test", WaitMsBeforeAsync: 5000 }, output: { output: "ok", exit_code: 0 } },
    })).toMatchObject({ tool: "shell", command: "npm test", exitCode: 0, output: "ok" });

    expect(classifyTool({
      name: "read_file",
      status: "completed",
      detail: { type: "unknown", input: { Path: "/repo/a.ts", StartLine: 10, EndLine: 25 }, output: "code" },
    })).toMatchObject({ tool: "read", filePath: "/repo/a.ts", offset: 10, limit: 16 });

    expect(classifyTool({
      name: "write_file",
      status: "completed",
      detail: { type: "unknown", input: { Path: "/repo/b.ts", Content: "export const x = 1;\n" } },
    })).toMatchObject({ tool: "write", filePath: "/repo/b.ts", code: "export const x = 1;\n" });

    expect(classifyTool({
      name: "edit_file",
      status: "completed",
      detail: { type: "unknown", input: { Path: "/repo/b.ts", Target: "x = 1", Replacement: "x = 2" } },
    })).toMatchObject({ tool: "edit", filePath: "/repo/b.ts", diff: "-x = 1\n+x = 2", diffFromText: true });

    expect(classifyTool({
      name: "search_web",
      status: "completed",
      detail: { type: "unknown", input: { query: "paseo plugin" }, output: "Summary" },
    })).toMatchObject({ tool: "search", search: { toolName: "web_search", query: "paseo plugin" } });

    expect(classifyTool({
      name: "invoke_subagent",
      status: "completed",
      detail: { type: "unknown", input: { TypeName: "research", Role: "Code Auditor", Prompt: "Check logs" }, output: "Done" },
    })).toMatchObject({ tool: "sub_agent", subAgent: { subAgentType: "research", description: "Code Auditor", prompt: "Check logs" } });

    expect(classifyTool({
      name: "manage_task",
      status: "completed",
      detail: { type: "unknown", input: { Action: "status", TaskId: "task-12345678" }, output: "running" },
    }).activity).toMatchObject({ verb: "Task", target: "status task-123" });

    expect(classifyTool({
      name: "schedule",
      status: "completed",
      detail: { type: "unknown", input: { DurationSeconds: 120, Prompt: "Check build" } },
    }).activity).toMatchObject({ verb: "Schedule", target: "Check build", meta: ["in 2m"] });

    expect(classifyTool({
      name: "run_workflow",
      status: "completed",
      detail: { type: "unknown", input: { Description: "Fan out checks", Script: "print(1)" } },
    }).activity).toMatchObject({ verb: "Workflow", target: "Fan out checks" });

    expect(classifyTool({
      name: "swarm",
      status: "completed",
      detail: { type: "unknown", input: { action: "add", name: "worker", n: 2 } },
    }).activity).toMatchObject({ verb: "Swarm", target: "add worker", meta: ["2 workers"] });

    expect(classifyTool({
      name: "send_message",
      status: "completed",
      detail: { type: "unknown", input: { Recipient: "agent-abcdef123456", Message: "Status update" } },
    }).activity).toMatchObject({ verb: "Sent message", target: "Status update", meta: ["to agent-ab"] });

    // Folding matches both ACP-mapped and unmapped shapes.
    const unmappedEdit = {
      name: "edit_file",
      status: "completed",
      detail: { type: "unknown", input: { Path: "/repo/a.ts", Target: "a", Replacement: "b" } },
    } as unknown as ToolCallTimelineItem;
    expect(foldedWorkVerb(unmappedEdit)).toBe("edit");
    expect(foldedFilePath(unmappedEdit)).toBe("/repo/a.ts");
    expect(foldsIntoFileCard(unmappedEdit)).toBe(true);

    const mappedCmd = {
      name: "run_command",
      status: "completed",
      detail: { type: "shell", command: "npm test", exitCode: 0 },
    } as unknown as ToolCallTimelineItem;
    expect(foldedWorkVerb(mappedCmd)).toBe("command");
    expect(foldedWorkVerb({
      name: "run_command",
      status: "completed",
      detail: { type: "unknown", input: { CommandLine: "npm test" }, output: { exit_code: 1 } },
    } as unknown as ToolCallTimelineItem)).toBeNull();
  });
});
