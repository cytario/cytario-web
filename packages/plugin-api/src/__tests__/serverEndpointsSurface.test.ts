import type { ServerEndpointContribution } from "../serverEndpoints";

const loader = async () => Response.json({});
const action = async () => Response.json({});

describe("server-endpoint contribution surface", () => {
  test("a contribution without userMgmtAction still satisfies the type", () => {
    const legacy: ServerEndpointContribution = {
      path: "/catalog",
      auth: "session",
      loader,
    };
    expect(legacy.userMgmtAction).toBeUndefined();
    expect(legacy.scope).toBeUndefined();
  });

  test("userMgmtAction declares the action the endpoint performs", () => {
    const run: ServerEndpointContribution = {
      path: "/run",
      auth: "session",
      action,
      userMgmtAction: { kind: "runAnalysis" },
    };
    expect(run.userMgmtAction).toEqual({ kind: "runAnalysis" });
  });

  test("an action whose counts live in the request body is not declarable", () => {
    const invite = {
      path: "/invite",
      auth: "session" as const,
      action,
      // An invite's counts come from the body, so the host reads them there;
      // the contribution marker only accepts an up-front statable action.
      // @ts-expect-error invite is not an up-front statable action
      userMgmtAction: { kind: "invite", inviteCount: 2 },
    } satisfies ServerEndpointContribution;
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
