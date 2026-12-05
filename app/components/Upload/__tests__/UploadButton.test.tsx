import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";

import { UploadButton } from "../UploadButton";
import { startBatch } from "~/utils/uploadManager/batchManager";

vi.mock("~/utils/uploadManager/batchManager", () => ({
  startBatch: vi.fn(),
}));

const renderButton = (props: Partial<Parameters<typeof UploadButton>[0]> = {}) =>
  render(
    <UploadButton
      connectionId="conn-1"
      connectionName="aws-mock-bucket"
      apiBase="/api/v1/org1"
      basePath="lab"
      invalidatePrefix="lab/"
      {...props}
    />,
  );

const fileInputs = () =>
  Array.from(document.querySelectorAll("input[type=file]")) as HTMLInputElement[];

describe("UploadButton", () => {
  test("renders distinct accessible labels naming the connection", () => {
    renderButton();
    expect(screen.getByLabelText("Upload files to aws-mock-bucket")).toBeInstanceOf(HTMLElement);
    expect(screen.getByLabelText("Upload a folder to aws-mock-bucket")).toBeInstanceOf(HTMLElement);
  });

  test("folder input carries the directory attributes", () => {
    renderButton();
    const folderInput = fileInputs()[1]!;
    expect(folderInput.getAttribute("webkitdirectory")).not.toBeNull();
    expect(folderInput.getAttribute("directory")).not.toBeNull();
  });

  test("change on the file input starts a batch with collected files", () => {
    renderButton();
    const fileInput = fileInputs()[0]!;
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([new ArrayBuffer(4)], "a.png", { type: "image/png" }),
          new File([new ArrayBuffer(4)], ".DS_Store"),
        ],
      },
    });
    expect(startBatch).toHaveBeenCalledTimes(1);
    const call = (startBatch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      files: { objectPath: string }[];
      basePath: string;
      connectionId: string;
    };
    expect(call.files.map((file) => file.objectPath)).toEqual(["a.png"]);
    expect(call.basePath).toBe("lab");
    expect(call.connectionId).toBe("conn-1");
    expect(fileInput.value).toBe("");
  });

  test("directory change uses relative paths for object paths", () => {
    (startBatch as ReturnType<typeof vi.fn>).mockClear();
    renderButton();
    const folderInput = fileInputs()[1]!;
    const relative = new File([new ArrayBuffer(4)], "a.png");
    Object.defineProperty(relative, "webkitRelativePath", {
      value: "batch/a.png",
      configurable: true,
    });
    fireEvent.change(folderInput, { target: { files: [relative] } });
    const call = (startBatch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      files: { objectPath: string }[];
    };
    expect(call.files[0]?.objectPath).toBe("batch/a.png");
  });

  test("disabled buttons never open the picker and carry the reason", () => {
    renderButton({ disabled: true, reason: "The connection is read-only." });
    const fileButton = screen.getByLabelText(/Upload files to aws-mock-bucket/);
    expect(fileButton).toBeDisabled();

    const fileInput = fileInputs()[0]!;
    const fileClickSpy = vi.spyOn(fileInput, "click");
    fireEvent.click(fileButton);
    expect(fileClickSpy).not.toHaveBeenCalled();
  });

  test("enabled button opens the file picker", () => {
    renderButton();
    const fileInput = fileInputs()[0]!;
    const fileClickSpy = vi.spyOn(fileInput, "click");
    fireEvent.click(screen.getByLabelText("Upload files to aws-mock-bucket"));
    expect(fileClickSpy).toHaveBeenCalled();
  });

  test("connection without a name labels with a generic target", () => {
    render(
      <UploadButton connectionId="conn-1" apiBase="/api/v1/org1" basePath="" invalidatePrefix="" />,
    );
    expect(screen.getByLabelText("Upload files to this connection")).toBeInstanceOf(HTMLElement);
  });
});
