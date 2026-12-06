import { ComputeRoleUnavailableError } from "../host";

test("ComputeRoleUnavailableError carries a stable name for cross-version detection", () => {
  const err = new ComputeRoleUnavailableError("org-1");
  expect(err).toBeInstanceOf(Error);
  expect(err.name).toBe("ComputeRoleUnavailableError");
  expect(err.message).toContain("org-1");
});
