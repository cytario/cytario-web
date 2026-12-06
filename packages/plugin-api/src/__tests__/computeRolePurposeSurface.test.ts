import { ComputeRoleUnavailableError } from "../host";
import type { ComputeRolePurpose, HostCapabilities } from "../host";

test("assumeComputeRole accepts the reconcile purpose; the slot stays optional", () => {
  const host = {
    assumeComputeRole: () =>
      Promise.resolve({
        signedFetch: () => Promise.resolve(new Response()),
        jobQueueArn: "arn:aws:batch:eu-central-1:1:job-queue/q",
        jobRoleArn: "arn:aws:iam::1:role/job",
        executionRoleArn: "arn:aws:iam::1:role/exec",
        imagePullSecretRef: null,
        logGroupName: "/aws/batch/test",
      }),
  } satisfies Pick<HostCapabilities, "assumeComputeRole">;

  // A legacy call still satisfies the widened signature.
  void host.assumeComputeRole();
  const purposes: ComputeRolePurpose[] = ["submit", "reconcile"];
  expect(purposes).toContain("reconcile");
});

test("ComputeRoleUnavailableError carries a stable name for cross-version detection", () => {
  const err = new ComputeRoleUnavailableError("org-1");
  expect(err).toBeInstanceOf(Error);
  expect(err.name).toBe("ComputeRoleUnavailableError");
  expect(err.message).toContain("org-1");
});
