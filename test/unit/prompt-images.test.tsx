import React from "react";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./helpers/quiet-renderer";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  lastUserMessageAt: "2026-12-08T01:00:00.000Z" as string | null,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => state.rpc,
  useAgent: (_id: string, selector: (agent: { lastUserMessageAt: string | null }) => unknown) =>
    selector({ lastUserMessageAt: state.lastUserMessageAt }),
}));

import { matchPromptImages, resetPromptImagesCache, usePromptImages } from "../../client/state/prompt-images";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.resetAllMocks();
  resetPromptImagesCache();
  state.lastUserMessageAt = "2026-12-08T01:00:00.000Z";
});

afterEach(() => {
  if (renderer) act(() => renderer!.unmount());
  renderer = undefined;
});

function Probe({ agentId, messageId, clientMessageId, timestampMs }: {
  agentId: string;
  messageId?: string;
  clientMessageId?: string;
  timestampMs?: number;
}) {
  const images = usePromptImages(agentId, { messageId, clientMessageId, timestampMs });
  return React.createElement("Probe", { count: images.length, paths: images.map((entry) => entry.path) });
}

describe("prompt images store", () => {
  it("matches prompts by messageId, clientMessageId, or unique nearby timestamp", () => {
    const prompts = [
      {
        messageId: "m1",
        clientMessageId: "c1",
        timestampMs: 10_000,
        images: [{ id: "1", path: "/tmp/a.png" }],
      },
      {
        timestampMs: 20_000,
        images: [{ id: "2", path: "/tmp/b.png" }],
      },
    ];
    expect(matchPromptImages(prompts, { messageId: "m1" }).map((item) => item.id)).toEqual(["1"]);
    expect(matchPromptImages(prompts, { clientMessageId: "c1" }).map((item) => item.id)).toEqual(["1"]);
    expect(matchPromptImages(prompts, { timestampMs: 20_500 }).map((item) => item.id)).toEqual(["2"]);
    expect(matchPromptImages(prompts, { timestampMs: 30_000 })).toEqual([]);
  });

  it("issues one RPC per agent across mounted prompt rows and updates when lastUserMessageAt advances", async () => {
    state.rpc.mockResolvedValueOnce({
      prompts: [
        { messageId: "m1", images: [{ id: "i1", path: "/tmp/first.png" }] },
      ],
    });
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Probe, { agentId: "ag1", messageId: "m1" }),
          React.createElement(Probe, { agentId: "ag1", messageId: "m2" }),
        ),
      );
    });
    expect(state.rpc).toHaveBeenCalledTimes(1);
    const probes = renderer!.root.findAllByType("Probe" as never);
    expect(probes[0]!.props.paths).toEqual(["/tmp/first.png"]);
    expect(probes[1]!.props.paths).toEqual([]);

    state.lastUserMessageAt = "2026-12-08T01:05:00.000Z";
    state.rpc.mockResolvedValueOnce({
      prompts: [
        { messageId: "m1", images: [{ id: "i1", path: "/tmp/first.png" }] },
        { messageId: "m2", images: [{ id: "i2", path: "/tmp/second.png" }] },
      ],
    });
    await act(async () => {
      renderer!.update(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Probe, { agentId: "ag1", messageId: "m1" }),
          React.createElement(Probe, { agentId: "ag1", messageId: "m2" }),
        ),
      );
    });
    expect(state.rpc).toHaveBeenCalledTimes(2);
    expect(renderer!.root.findAllByType("Probe" as never)[1]!.props.paths).toEqual(["/tmp/second.png"]);
  });
});
