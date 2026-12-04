import type { ServerEndpointContribution } from "../serverEndpoints";
import type { UserManagementAction } from "../userManagementGate";

const loader = async () => Response.json({});
const action = async () => Response.json({});

describe("server-endpoint contribution surface", () => {
  test("a contribution predating userMgmtAction still satisfies the type", () => {
    const legacy: ServerEndpointContribution = {
      path: "/catalog",
      auth: "session",
      loader,
    };
    expect(legacy.userMgmtAction).toBeUndefined();
    expect(legacy.scope).toBeUndefined();
  });

  test("userMgmtAction declares the action the endpoint performs", () => {
    const runAnalysis: UserManagementAction = { kind: "runAnalysis" };
    const run: ServerEndpointContribution = {
      path: "/run",
      auth: "session",
      action,
      userMgmtAction: runAnalysis,
    };
    expect(run.userMgmtAction).toEqual({ kind: "runAnalysis" });

    // The marker takes the same action union the host consults a gate with, so
    // a gate reads it exactly as it reads an invite.
    const invite: ServerEndpointContribution = {
      path: "/invite",
      auth: "session",
      action,
      userMgmtAction: { kind: "invite", inviteCount: 2 },
    };
    expect(invite.userMgmtAction?.kind).toBe("invite");
  });

  test("the marker is optional at every other combination the type allows", () => {
    // A carve-out cannot use it (the host has no identity to consult with), and
    // a bare org-scoped reader has no action to gate: both stay valid shapes.
    const carveOut: ServerEndpointContribution = {
      path: "/reconcile",
      auth: "deployment-secret",
      scope: "org-agnostic",
      action,
    };
    expect(carveOut.userMgmtAction).toBeUndefined();
    expect(carveOut.auth).toBe("deployment-secret");
  });
});
