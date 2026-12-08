import { renderHook } from "@testing-library/react";
import { useRevalidator } from "react-router";

import {
  announceSessionRefresh,
  SESSION_CHANNEL,
  SESSION_REFRESHED,
  useSessionChannelRefresh,
} from "../useSessionChannel";

vi.mock("react-router", () => ({
  useRevalidator: vi.fn(() => ({ revalidate: vi.fn(async () => {}) })),
}));

/** jsdom ships no BroadcastChannel — a minimal same-process stand-in. */
class MockBroadcastChannel {
  static instances: MockBroadcastChannel[] = [];

  readonly name: string;

  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(name: string) {
    this.name = name;
    MockBroadcastChannel.instances.push(this);
  }

  postMessage(data: unknown) {
    for (const instance of MockBroadcastChannel.instances) {
      if (instance !== this && instance.name === this.name) {
        instance.onmessage?.(new MessageEvent("message", { data }));
      }
    }
  }

  close() {
    MockBroadcastChannel.instances = MockBroadcastChannel.instances.filter(
      (instance) => instance !== this,
    );
  }
}

describe("useSessionChannel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("BroadcastChannel", MockBroadcastChannel);
    MockBroadcastChannel.instances = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("a sibling tab's refresh ping triggers revalidation", () => {
    const revalidate = vi.fn(async () => {});
    vi.mocked(useRevalidator).mockReturnValue({ revalidate } as never);

    renderHook(() => useSessionChannelRefresh());
    // A different tab announces (own channel instance — never its own listener).
    announceSessionRefresh();

    expect(revalidate).toHaveBeenCalledTimes(1);
  });

  test("a message with another payload does not revalidate", () => {
    const revalidate = vi.fn(async () => {});
    vi.mocked(useRevalidator).mockReturnValue({ revalidate } as never);

    renderHook(() => useSessionChannelRefresh());
    const other = new MockBroadcastChannel(SESSION_CHANNEL);
    other.postMessage("unrelated");

    expect(revalidate).not.toHaveBeenCalled();
  });

  test("unmount closes the subscription", () => {
    const revalidate = vi.fn(async () => {});
    vi.mocked(useRevalidator).mockReturnValue({ revalidate } as never);

    const { unmount } = renderHook(() => useSessionChannelRefresh());
    const listenersBefore = MockBroadcastChannel.instances.length;
    unmount();

    expect(MockBroadcastChannel.instances).toHaveLength(listenersBefore - 1);
    expect(SESSION_REFRESHED).toBe("session-refreshed");
  });
});
