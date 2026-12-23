import { renderHook } from "@testing-library/react";
import { describe, expect, test } from "vitest";

import { useSignedFetch } from "../useSignedFetch";

describe("useSignedFetch", () => {
  test("keeps one signedFetch identity across re-renders", () => {
    // Viewers list it in their load-effect deps: a fresh identity per render
    // re-runs their load and tears down in-flight state.
    const { result, rerender } = renderHook(
      ({ region }: { region: string | undefined }) => useSignedFetch("conn-1", region),
      { initialProps: { region: "eu-central-1" } },
    );

    const first = result.current;
    rerender({ region: "eu-central-1" });
    rerender({ region: "eu-central-1" });
    expect(result.current).toBe(first);

    rerender({ region: "us-east-1" });
    expect(result.current).not.toBe(first);
  });
});
