import type { ServerEndpointContribution } from "../serverEndpoints";

const action = async () => Response.json({});

describe("server-endpoint contribution surface", () => {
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
});
