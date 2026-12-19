import "@testing-library/jest-dom/vitest";
import { mockAnimationsApi } from "jsdom-testing-mocks";
import { createElement } from "react";
import { beforeAll } from "vitest";

// Node.js 24's built-in localStorage is broken without --localstorage-file,
// and happy-dom doesn't fully override it — provide a working Storage
// implementation for the Zustand persist middleware.
function createStorageMock(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  };
}

Object.defineProperty(globalThis, "localStorage", {
  value: createStorageMock(),
  writable: true,
});

Object.defineProperty(globalThis, "sessionStorage", {
  value: createStorageMock(),
  writable: true,
});

// Mock the well-known endpoints for authentication
vi.mock("~/.server/auth/wellKnownEndpoints", () => ({
  wellKnownEndpoints: {
    authorization_endpoint: "http://auth.example.com/authorize",
    token_endpoint: "http://auth.example.com/token",
    revocation_endpoint: "http://auth.example.com/revoke",
    end_session_endpoint: "http://auth.example.com/logout",
    userinfo_endpoint: "http://auth.example.com/userinfo",
  },
}));

// The real client connects and logs from socket events as soon as it is
// imported, which can land after a test file's worker has torn down. Tests that
// exercise Redis mock this module themselves; anything else calling it fails loudly.
vi.mock("~/.server/db/redis", () => ({
  redis: new Proxy(
    {},
    {
      get: (_target, property) => () => {
        throw new Error(
          `redis.${String(property)}() called in a unit test — mock ~/.server/db/redis in that test`,
        );
      },
    },
  ),
}));

vi.mock("~/components/Tooltip/Tooltip", () => ({
  Tooltip: vi.fn(({ children }) => createElement("div", { "data-testid": "tooltip" }, children)),
}));

beforeAll(() => {
  process.env.LANG = "en_US.UTF-8";
  process.env.LC_ALL = "en_US.UTF-8";
  // Node-environment test tiers (`// @vitest-environment node`) have no window.
  if (typeof window !== "undefined") mockAnimationsApi();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});
