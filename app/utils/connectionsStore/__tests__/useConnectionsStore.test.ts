import { Credentials } from "@aws-sdk/client-sts";

import {
  firstSelectableConnectionId,
  resolveResourceId,
  select,
  selectHttpsUrl,
} from "../selectors";
import { useConnectionsStore } from "../useConnectionsStore";
import mock from "~/utils/__tests__/__mocks__";

describe("useConnectionsStore", () => {
  const credentials = mock.credentials();
  const connectionConfig = mock.connectionConfig({
    id: "test-conn",
    name: "test-conn",
    bucketName: "test-bucket",
  });

  /**
   * Helper: seed the store with a single connection. The non-secret provider
   * region/endpoint now live in the resolved-provider map, not on the config row.
   */
  const seed = (
    config = connectionConfig,
    creds: Credentials | null = credentials,
    provider?: {
      region: string;
      endpoint: string | null;
      allowsSharing?: boolean;
      accessLevel?: "read-only" | "annotate" | "read-write" | "admin";
      isPublic?: boolean;
      browserUploadSupported?: boolean;
    },
  ) => {
    useConnectionsStore.getState().setConnections(
      [config],
      { [config.id]: creds as Credentials },
      {},
      provider
        ? {
            [config.id]: {
              allowsSharing: false,
              accessLevel: "read-only",
              isPublic: false,
              browserUploadSupported: false,
              ...provider,
            },
          }
        : {},
    );
  };

  beforeEach(() => {
    useConnectionsStore.setState({ connections: {}, lockedConnections: [] });
  });

  describe("setConnections", () => {
    test("joins configs[] with name-keyed credentials", () => {
      const configs = [
        mock.connectionConfig({ id: "conn-a", name: "conn-a" }),
        mock.connectionConfig({ id: "conn-b", name: "conn-b" }),
      ];
      const credsByName = {
        "conn-a": mock.credentials({ AccessKeyId: "key-a" }),
        "conn-b": mock.credentials({ AccessKeyId: "key-b" }),
      };

      useConnectionsStore.getState().setConnections(configs, credsByName);

      const { connections } = useConnectionsStore.getState();
      expect(connections["conn-a"]?.credentials?.AccessKeyId).toBe("key-a");
      expect(connections["conn-b"]?.credentials?.AccessKeyId).toBe("key-b");
    });

    test("prunes connections that are no longer in the input", () => {
      seed();
      useConnectionsStore.getState().setConnections([], {});
      expect(useConnectionsStore.getState().connections).toEqual({});
    });

    test("keeps configs without matching credentials, flagged as errored", () => {
      const configs = [
        mock.connectionConfig({ id: "conn-a", name: "conn-a" }),
        mock.connectionConfig({ id: "conn-b", name: "conn-b" }),
      ];
      const partial = {
        "conn-a": mock.credentials(),
        // conn-b has no credentials
      };

      useConnectionsStore.getState().setConnections(configs, partial, {
        "conn-b": "STS assume role failed",
      });

      const { connections } = useConnectionsStore.getState();
      // Credentialed connection is usable immediately — no stuck "loading".
      expect(connections["conn-a"]?.status).toBe("connected");
      // Broken connection stays visible/manageable rather than vanishing.
      expect(connections["conn-b"]?.credentials).toBeNull();
      expect(connections["conn-b"]?.status).toBe("error");
      expect(connections["conn-b"]?.statusMessage).toBe("STS assume role failed");
    });

    test("a credential-less connection with no mint error is connected (public)", () => {
      useConnectionsStore.getState().setConnections(
        [mock.connectionConfig({ id: "public-conn", name: "public-conn" })],
        {},
        {},
        {
          "public-conn": {
            region: "us-east-1",
            endpoint: null,
            allowsSharing: false,
            accessLevel: "read-only",
            isPublic: true,
            browserUploadSupported: false,
          },
        },
      );

      const { connections } = useConnectionsStore.getState();
      expect(connections["public-conn"]?.credentials).toBeNull();
      expect(connections["public-conn"]?.status).toBe("connected");
      expect(connections["public-conn"]?.statusMessage).toBeUndefined();
    });

    test("sibling connections sharing a bucket each get their own entry", () => {
      const configA = mock.connectionConfig({
        id: "conn-a",
        name: "conn-a",
        bucketName: "shared-bucket",
      });
      const configB = mock.connectionConfig({
        id: "conn-b",
        name: "conn-b",
        bucketName: "shared-bucket",
      });

      useConnectionsStore.getState().setConnections([configA, configB], {
        "conn-a": credentials,
        "conn-b": credentials,
      });

      const { connections } = useConnectionsStore.getState();
      expect(connections["conn-a"]?.connectionConfig).toEqual(configA);
      expect(connections["conn-b"]?.connectionConfig).toEqual(configB);
      expect(Object.keys(connections)).toEqual(["conn-a", "conn-b"]);
    });
  });

  describe("setLockedConnections", () => {
    test("defaults to an empty set", () => {
      expect(useConnectionsStore.getState().lockedConnections).toEqual([]);
    });

    test("replaces the locked set, carrying the gate's call to action", () => {
      seed();
      const locked = [
        {
          id: "test-conn",
          message: "Upgrade plan to browse private data.",
          resolveUrl: "https://admin.cytario.com/billing",
          resolveLabel: "Upgrade plan",
        },
      ];
      useConnectionsStore.getState().setLockedConnections(locked);
      expect(useConnectionsStore.getState().lockedConnections).toEqual(locked);

      useConnectionsStore.getState().setLockedConnections([]);
      expect(useConnectionsStore.getState().lockedConnections).toEqual([]);
    });

    test("a locked connection keeps its config but never a credential", () => {
      // The lock is enforced server-side: a locked row's credential is never
      // minted and never shipped, so the store must hold none — anything else
      // means a browser (or devtools) can sign its own S3 requests.
      useConnectionsStore.getState().setConnections([connectionConfig], {});
      useConnectionsStore.getState().setLockedConnections([{ id: "test-conn" }]);

      const connection = useConnectionsStore.getState().connections["test-conn"];
      expect(connection?.connectionConfig).toEqual(connectionConfig);
      expect(connection?.credentials).toBeNull();
    });
  });

  describe("lockedConnection selectors", () => {
    test("select.lockedConnection exposes the gate's entry for a locked row", () => {
      seed();
      expect(select.lockedConnection("test-conn")(useConnectionsStore.getState())).toBeUndefined();

      const locked = { id: "test-conn", resolveUrl: "https://admin.cytario.com/billing" };
      useConnectionsStore.getState().setLockedConnections([locked]);

      expect(select.lockedConnection("test-conn")(useConnectionsStore.getState())).toEqual(locked);
      expect(select.lockedConnections(useConnectionsStore.getState())).toEqual([locked]);
    });

    test("firstSelectableConnectionId skips a locked connection", () => {
      expect(firstSelectableConnectionId(["conn-locked", "conn-open"], ["conn-locked"])).toBe(
        "conn-open",
      );
      // Every row locked: the first is still named, so the listing shows the
      // locked row rather than pretending the org has no connections.
      expect(firstSelectableConnectionId(["conn-locked"], ["conn-locked"])).toBe("conn-locked");
      expect(firstSelectableConnectionId([], [])).toBeUndefined();
    });
  });

  describe("selectors", () => {
    test("select.credentials returns the connection's credentials", () => {
      expect(select.credentials("missing")(useConnectionsStore.getState())).toBeUndefined();

      seed();

      expect(select.credentials("test-conn")(useConnectionsStore.getState())).toEqual(credentials);
    });

    test("selectHttpsUrl returns null when connection is not in store", () => {
      expect(
        selectHttpsUrl("missing/data/file.ome.tif")(useConnectionsStore.getState()),
      ).toBeNull();
    });

    test("selectHttpsUrl rejoins configured prefix before the pathName (C-161)", () => {
      seed(
        mock.connectionConfig({
          id: "prefixed-conn",
          name: "prefixed-conn",
          bucketName: "my-bucket",
          prefix: "tenant-a",
        }),
        credentials,
        { region: "eu-central-1", endpoint: null },
      );

      const url = selectHttpsUrl("prefixed-conn/sample-001.ome.tif")(
        useConnectionsStore.getState(),
      );

      expect(url).toBe(
        "https://s3.eu-central-1.amazonaws.com/my-bucket/tenant-a/sample-001.ome.tif",
      );
    });

    test("selectHttpsUrl omits prefix join when prefix is empty", () => {
      seed(
        mock.connectionConfig({
          id: "no-prefix",
          name: "no-prefix",
          bucketName: "my-bucket",
          prefix: "",
        }),
        credentials,
        { region: "eu-central-1", endpoint: null },
      );

      const url = selectHttpsUrl("no-prefix/file.ome.tif")(useConnectionsStore.getState());

      expect(url).toBe("https://s3.eu-central-1.amazonaws.com/my-bucket/file.ome.tif");
    });

    test("resolveResourceId resolves a public connection with null credentials", () => {
      seed(
        mock.connectionConfig({
          id: "public-conn",
          name: "public-conn",
          bucketName: "my-bucket",
        }),
        null,
        { region: "eu-central-1", endpoint: null, isPublic: true, accessLevel: "read-only" },
      );

      const resolved = resolveResourceId("public-conn/image.ome.tif");
      expect(resolved.credentials).toBeNull();
      expect(resolved.httpsUrl).toBe(
        "https://s3.eu-central-1.amazonaws.com/my-bucket/image.ome.tif",
      );
    });

    test("resolveResourceId exposes httpsUrl matching selectHttpsUrl", () => {
      seed(
        mock.connectionConfig({
          id: "prefixed-conn",
          name: "prefixed-conn",
          bucketName: "my-bucket",
          prefix: "data",
        }),
        credentials,
        { region: "eu-central-1", endpoint: null },
      );

      const resourceId = "prefixed-conn/image.ome.tif";
      const resolved = resolveResourceId(resourceId);
      const selectorUrl = selectHttpsUrl(resourceId)(useConnectionsStore.getState());

      expect(resolved.httpsUrl).toBe(selectorUrl);
    });
  });

  describe("persistence", () => {
    test("store is in-memory only — no persist middleware attached", () => {
      // The store must not expose a `.persist` API. STS credentials are
      // sensitive enough that they must never be written to
      // sessionStorage / localStorage.
      expect((useConnectionsStore as unknown as { persist?: unknown }).persist).toBeUndefined();
    });

    test("no `connections-storage` key written to sessionStorage", () => {
      seed();

      // Persist middleware would have written this on first state change.
      expect(sessionStorage.getItem("connections-storage")).toBeNull();
    });
  });
});
