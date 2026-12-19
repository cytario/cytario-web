import { act, render } from "@testing-library/react";
import { describe, expect, test, vi, beforeEach } from "vitest";

import { UploadToastsBridge } from "../UploadToastsBridge";
import { __resetUploadStore, useUploadStore } from "~/utils/uploadManager/uploadStore";

const toast = vi.fn();

vi.mock("@cytario/design", () => ({
  useToast: () => ({ toast }),
}));

describe("UploadToastsBridge", () => {
  beforeEach(() => {
    __resetUploadStore();
    toast.mockClear();
  });

  test("fires a success toast when a batch completes", () => {
    useUploadStore.setState({
      entries: [
        {
          id: "u1",
          fileName: "a.png",
          objectPath: "a.png",
          size: 10,
          sentBytes: 10,
          status: "completed",
        },
        {
          id: "u2",
          fileName: "b.png",
          objectPath: "b.png",
          size: 10,
          sentBytes: 10,
          status: "completed",
        },
      ],
    });
    render(<UploadToastsBridge />);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    expect(toast).toHaveBeenCalledTimes(1);
  });

  test("fires an error toast carrying the server message for a failed file", () => {
    useUploadStore.setState({
      entries: [
        {
          id: "u1",
          fileName: "a.png",
          objectPath: "a.png",
          size: 10,
          sentBytes: 4,
          status: "failed",
          error: 'Connection "aws-mock-bucket" does not permit general write at path "x"',
        },
      ],
    });
    render(<UploadToastsBridge />);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "error",
        message: expect.stringContaining("does not permit general write"),
      }),
    );
  });

  test("fires an info toast when every file was cancelled", () => {
    useUploadStore.setState({
      entries: [
        {
          id: "u1",
          fileName: "a.png",
          objectPath: "a.png",
          size: 10,
          sentBytes: 2,
          status: "cancelled",
        },
      ],
    });
    render(<UploadToastsBridge />);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "info" }));
  });

  test("stays quiet while uploads are in flight", () => {
    useUploadStore.setState({
      entries: [
        {
          id: "u1",
          fileName: "a.png",
          objectPath: "a.png",
          size: 10,
          sentBytes: 2,
          status: "uploading",
        },
      ],
    });
    render(<UploadToastsBridge />);
    expect(toast).not.toHaveBeenCalled();
  });

  test("announces each distinct batch exactly once, even with equal sizes", async () => {
    useUploadStore.setState({
      entries: [
        {
          id: "upload-1",
          fileName: "a.png",
          objectPath: "a.png",
          size: 10,
          sentBytes: 10,
          status: "completed",
        },
      ],
    });
    render(<UploadToastsBridge />);
    expect(toast).toHaveBeenCalledTimes(1);

    await act(async () => {
      useUploadStore.setState({
        entries: [
          {
            id: "upload-2",
            fileName: "b.png",
            objectPath: "b.png",
            size: 10,
            sentBytes: 10,
            status: "completed",
          },
        ],
      });
    });

    expect(toast).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ variant: "success" }));
  });
});
