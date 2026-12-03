import { beforeEach, describe, expect, test, vi } from "vitest";

import { Image, Loader } from "../core/ome.tif.types";
import { viewerStorePartialize } from "../core/persistence";
import { createViewerStore } from "../createViewerStore";
import { select } from "../selectors";
import { createDefaultLayersStateEntry, type ViewState } from "../types";

// Channel metadata is never persisted — the loader re-derives it from the
// image on every open. These pin that contract: a persisted snapshot carries
// the user's per-preset channel settings only, and the channel set itself is
// rebuilt from whatever the loader currently reports.
const STORE_KEY = "ViewerStore-rehydrate-test";

const idb = vi.hoisted(() => ({ entries: new Map<string, unknown>() }));

vi.mock("idb-keyval", () => ({
  createStore: () => "store",
  get: async (key: string) => idb.entries.get(key),
  update: async (key: string, updater: (value: unknown) => unknown) => {
    idb.entries.set(key, updater(idb.entries.get(key)));
  },
}));

beforeEach(() => {
  idb.entries.clear();
});

/** Stats loads chain several awaits (cache read, raster read, cache write). */
const settle = async () => {
  for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0);
};

const mockLoader = (
  getRaster: () => Promise<unknown> = async () => ({
    data: new Uint16Array(64 * 64).fill(1000),
    width: 64,
    height: 64,
  }),
) =>
  [
    {
      type: "tiff",
      url: "http://example.com/data.tiff",
      dtype: "Uint16",
      shape: [1, 10, 1, 512, 512],
      labels: ["t", "c", "z", "y", "x"],
      tileSize: 512,
      getRaster,
    },
  ] as unknown as Loader;

const twoChannelImage = {
  ID: "Image:0",
  Pixels: {
    Type: "Uint16",
    DimensionOrder: "XYZCT",
    SizeX: 512,
    SizeY: 512,
    SizeC: 2,
    SizeZ: 1,
    SizeT: 1,
    PhysicalSizeXUnit: "",
    PhysicalSizeYUnit: "",
    PhysicalSizeZUnit: "",
    Channels: ["DAPI", "FITC"].map((name, i) => ({
      ID: `Channel:${i}`,
      Name: name,
      Color: [i * 20, 255 - i * 20, 128] as unknown as [number, number, number, number],
    })),
  },
} as Image;

const tenChannelNames = ["DAPI", "400", "CFP", "FITC", "Cy3", "Cy5", "TxR C", "Cy7", "690", "850"];

const tenChannelImage = {
  ID: "Image:0",
  Pixels: {
    Type: "Uint16",
    DimensionOrder: "XYZCT",
    SizeX: 8525,
    SizeY: 8665,
    SizeC: 10,
    SizeZ: 1,
    SizeT: 1,
    PhysicalSizeX: 0.325,
    PhysicalSizeY: 0.325,
    PhysicalSizeXUnit: "µm",
    PhysicalSizeYUnit: "µm",
    PhysicalSizeZUnit: "",
    Channels: tenChannelNames.map((name, i) => ({
      ID: `Channel:${i}`,
      Name: name,
      Color: [i * 20, 255 - i * 20, 128] as unknown as [number, number, number, number],
    })),
  },
} as Image;

/** The load path the viewer drives — the StoreEffects effect in
 *  ViewerStoreContext.tsx — plus a settle for the default channel's async
 *  enable. */
const loadImage = async (
  store: ReturnType<typeof createViewerStore>,
  image: Image,
  loader: Loader = mockLoader(),
): Promise<void> => {
  store.getState().setMetadata(image);
  store.getState().setLoader(loader);
  store.getState().setSharedViewsLoaded(true);
  await store.getState().initChannelsState();
  await settle();
};

/** pagehide flushes the debounced persist, so the snapshot is in localStorage. */
const flushPersistence = () => {
  window.dispatchEvent(new Event("pagehide"));
};

describe("rehydrated channel state", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    vi.useFakeTimers();
  });

  test("nothing channel-shaped is persisted, so the channel set always follows the loader", async () => {
    const first = createViewerStore(STORE_KEY, "user-a");
    await loadImage(first, twoChannelImage);
    await first.getState().setChannelVisibility("DAPI" as never, true);
    first.getState().setChannelColor("DAPI" as never, [12, 0, 255, 255]);

    const persisted = viewerStorePartialize(first.getState());
    expect(persisted).not.toHaveProperty("channels");
    expect(persisted).not.toHaveProperty("channelIds");
  });

  test("a user's saved per-channel settings survive the upgrade for channels that still exist", async () => {
    // Session 1: two channels; the user customises DAPI.
    const first = createViewerStore(STORE_KEY, "user-a");
    await loadImage(first, twoChannelImage);
    await first.getState().setChannelVisibility("DAPI" as never, true);
    first.getState().setChannelColor("DAPI" as never, [12, 0, 255, 255]);
    flushPersistence();

    // Session 2: the loader now reports the ten-channel set.
    const second = createViewerStore(STORE_KEY, "user-a");
    await loadImage(second, tenChannelImage);

    expect(second.getState().channelIds).toEqual(tenChannelNames);

    const preset = second.getState().layersStates[second.getState().imagePanels[0]];
    expect(preset?.channels["DAPI"]).toMatchObject({
      isVisible: true,
      color: [12, 0, 255],
    });
    // The panel must keep the user's preset, not adopt a fresh default
    // appended past it.
    expect(preset?.author).toBe("user-a");
  });

  test("a re-derivation that drops a channel leaves presets untouched, so nothing syncs to shared views", async () => {
    const store = createViewerStore(STORE_KEY, "user-a");
    await loadImage(store, tenChannelImage);
    await store.getState().setChannelVisibility("FITC" as never, true);
    const layersStatesBefore = store.getState().layersStates;

    const renamed = {
      ...tenChannelImage,
      Pixels: {
        ...tenChannelImage.Pixels,
        Channels: tenChannelNames.map((name, i) => ({
          ID: `Channel:${i}`,
          Name: name === "FITC" ? "FITC-new" : name,
        })),
      },
    } as Image;
    await loadImage(store, renamed);

    expect(store.getState().layersStates).toBe(layersStatesBefore);
    expect(store.getState().channelIds).toContain("FITC-new");
  });

  test("channel state is derived on every load — a same-session metadata change is picked up without any staleness check", async () => {
    const store = createViewerStore(STORE_KEY, "user-a");
    await loadImage(store, twoChannelImage);
    expect(store.getState().channelIds).toEqual(["DAPI", "FITC"]);

    // A second load of the same store with different metadata — no
    // staleness gate, no rehydration; the derivation just runs again.
    await loadImage(store, tenChannelImage);
    expect(store.getState().channelIds).toEqual(tenChannelNames);
    expect(store.getState().channels["FITC"]).toBeDefined();
    // The user's preset was not duplicated by the second derivation.
    expect(store.getState().layersStates.filter((ls) => ls.author === "user-a")).toHaveLength(1);
  });

  test("view wiring survives a reload: split view, selection, and a deliberately hidden first channel", async () => {
    const first = createViewerStore(STORE_KEY, "user-a");
    await loadImage(first, tenChannelImage);

    // The user splits the view, picks a later channel, and hides the first.
    first.getState().addImagePanel();
    await first.getState().setChannelVisibility("DAPI" as never, false);
    await first.getState().setChannelVisibility("Cy5" as never, true);
    first.getState().setSelectedChannelId("Cy5");
    flushPersistence();

    const second = createViewerStore(STORE_KEY, "user-a");
    await loadImage(second, tenChannelImage);

    const state = second.getState();
    expect(state.imagePanels).toHaveLength(2);
    expect(state.selectedChannelId).toBe("Cy5");
    const merged = select.channelsState(state);
    expect(merged?.["DAPI"]?.isVisible).toBe(false);
    expect(merged?.["Cy5"]?.isVisible).toBe(true);
  });

  test("a snapshot persisted with imagePanelIndex -1 heals on reload, keeping the saved view", async () => {
    // Persisted shape seen on DEV: views present, no active panel.
    const first = createViewerStore(STORE_KEY, "user-a");
    await loadImage(first, tenChannelImage);
    await first.getState().setChannelVisibility("Cy5" as never, true);
    first.getState().setChannelColor("Cy5" as never, [12, 0, 255, 255]);
    first.getState().setActiveImagePanelId(-1);
    flushPersistence();

    const second = createViewerStore(STORE_KEY, "user-a");
    expect(second.getState().imagePanelIndex).not.toBe(-1);
    await loadImage(second, tenChannelImage);

    const state = second.getState();
    expect(state.imagePanels.length).toBeGreaterThan(0);
    expect(state.imagePanelIndex).toBeGreaterThanOrEqual(0);
    expect(state.imagePanelIndex).toBeLessThanOrEqual(state.imagePanels.length - 1);
    const merged = select.channelsState(state);
    expect(merged?.["Cy5"]?.isVisible).toBe(true);
    expect(merged?.["Cy5"]?.color).toEqual([12, 0, 255]);
  });

  test("view wiring clamps a healed index of -1 to an active panel", async () => {
    // The merge heals -1 before wiring runs, so reach the wiring clamp
    // directly: set the broken shape (with a view present, so the
    // rehydrated-pointers branch is taken) after the store is built.
    const store = createViewerStore(STORE_KEY, "user-a");
    store.setState({
      imagePanels: [0],
      imagePanelIndex: -1,
      layersStates: [createDefaultLayersStateEntry("user-a")],
    });

    await loadImage(store, tenChannelImage);

    const state = store.getState();
    expect(state.imagePanels.length).toBeGreaterThan(0);
    expect(state.imagePanelIndex).toBe(0);
  });

  test("selecting a preset while the active panel index is -1 activates panel 0", async () => {
    const store = createViewerStore(STORE_KEY, "user-a");
    await loadImage(store, tenChannelImage);

    store.getState().setActiveImagePanelId(-1);
    const presetIndex = store.getState().layersStates.findIndex((ls) => ls.author === "user-a");
    store.getState().setActivePresetIndex(presetIndex);

    const state = store.getState();
    expect(state.imagePanelIndex).toBe(0);
    expect(state.imagePanels[state.imagePanelIndex]).toBe(presetIndex);
  });

  test("zoom and pan survive a reload of an image with the same extent", async () => {
    const first = createViewerStore(STORE_KEY, "user-a");
    await loadImage(first, tenChannelImage);
    first.getState().setViewStateActive({ zoom: -2, target: [1200, 3400] } as ViewState);
    flushPersistence();

    const second = createViewerStore(STORE_KEY, "user-a");
    await loadImage(second, tenChannelImage);

    expect(second.getState().viewStateActive).toMatchObject({ zoom: -2, target: [1200, 3400] });
  });

  test("a view framed for a different image extent is discarded so the panel re-fits", async () => {
    const first = createViewerStore(STORE_KEY, "user-a");
    await loadImage(first, twoChannelImage);
    first.getState().setViewStateActive({ zoom: 1, target: [256, 256] } as ViewState);
    flushPersistence();

    const second = createViewerStore(STORE_KEY, "user-a");
    expect(second.getState().viewStateActive).not.toBeNull();
    await loadImage(second, tenChannelImage);

    expect(second.getState().viewStateActive).toBeNull();
    expect(second.getState().viewStateImageSize).toBeNull();
  });

  test("a view persisted without its image extent is discarded on load", () => {
    const store = createViewerStore(STORE_KEY, "user-a");
    store.setState({
      viewStateActive: { zoom: 0, target: [0, 0] } as unknown as ViewState,
      viewStateImageSize: null,
    });

    store.getState().setMetadata(tenChannelImage);

    expect(store.getState().viewStateActive).toBeNull();
  });

  test("a selection whose channel vanished clamps to the first channel", async () => {
    const first = createViewerStore(STORE_KEY, "user-a");
    await loadImage(first, twoChannelImage);
    first.getState().setSelectedChannelId("FITC");
    flushPersistence();

    const second = createViewerStore(STORE_KEY, "user-a");
    // FITC renamed away in the new set — nothing of it survives.
    const renamed = {
      ...tenChannelImage,
      Pixels: {
        ...tenChannelImage.Pixels,
        Channels: tenChannelNames.map((name, i) => ({
          ID: `Channel:${i}`,
          Name: name === "FITC" ? "FITC-new" : name,
        })),
      },
    } as Image;
    await loadImage(second, renamed);

    expect(second.getState().selectedChannelId).toBe("DAPI");
  });

  test("a rehydrated store whose channels all vanished still enables the first real channel", async () => {
    // Session 1: the persisted preset's only enabled channel has no
    // counterpart in the new set — nothing survives the prune.
    const first = createViewerStore(STORE_KEY, "user-a");
    await loadImage(first, twoChannelImage);
    await first.getState().setChannelVisibility("FITC" as never, true);
    flushPersistence();

    const renamed = {
      ...tenChannelImage,
      Pixels: {
        ...tenChannelImage.Pixels,
        Channels: tenChannelNames.map((name, i) => ({
          ID: `Channel:${i}`,
          Name: name === "FITC" ? "FITC-new" : name,
        })),
      },
    } as Image;

    const second = createViewerStore(STORE_KEY, "user-a");
    await loadImage(second, renamed);

    const merged = select.channelsState(second.getState());
    // All persisted channel ids are gone; the first real channel must still
    // be enabled.
    expect(merged?.["DAPI"]?.isVisible).toBe(true);
  });
});

describe("blank-preset rescue on load", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    vi.useFakeTimers();
  });

  const imageWithChannels = (names: string[]) =>
    ({
      ...tenChannelImage,
      Pixels: {
        ...tenChannelImage.Pixels,
        SizeC: names.length,
        Channels: names.map((name, i) => ({ ID: `Channel:${i}`, Name: name })),
      },
    }) as Image;

  const preset = (
    channels: Record<string, { isVisible: boolean }>,
    overrides: { shared?: boolean } = {},
  ) => ({ ...createDefaultLayersStateEntry("user-a"), channels, ...overrides });

  test("every blank panel in a split view gets the first channel, not only the first panel", async () => {
    const store = createViewerStore(STORE_KEY, "user-a");
    store.setState({
      layersStates: [preset({ DAPI: { isVisible: true } }), preset({ Gone: { isVisible: true } })],
      imagePanels: [0, 1],
      imagePanelIndex: 0,
    });

    await loadImage(store, imageWithChannels(["DAPI", "FITC"]));

    const [first, second] = store.getState().layersStates;
    expect(first.channels).toEqual({ DAPI: { isVisible: true } });
    expect(second.channels["DAPI"]?.isVisible).toBe(true);
  });

  test("a blank shared preset is left untouched", async () => {
    const store = createViewerStore(STORE_KEY, "user-a");
    store.setState({
      layersStates: [preset({ Gone: { isVisible: true } }, { shared: true })],
      imagePanels: [0],
      imagePanelIndex: 0,
    });

    await loadImage(store, imageWithChannels(["DAPI", "FITC"]));

    expect(store.getState().layersStates[0].channels).toEqual({ Gone: { isVisible: true } });
  });

  test("a brightfield image enables the RGB group over its full domain", async () => {
    const store = createViewerStore(STORE_KEY, "user-a");
    await loadImage(store, imageWithChannels(["Red", "Green", "Blue"]));

    const state = store.getState();
    const presetChannels = state.layersStates[state.imagePanels[0]].channels;
    for (const key of ["Red", "Green", "Blue"]) {
      expect(presetChannels[key]?.isVisible).toBe(true);
      expect(presetChannels[key]?.contrastLimits).toEqual(state.channels[key].domain);
    }
  });

  test("a channel whose stats fail is not left visible", async () => {
    const store = createViewerStore(STORE_KEY, "user-a");
    const failingLoader = mockLoader(async () => {
      throw new Error("decode failed");
    });

    await loadImage(store, imageWithChannels(["DAPI", "FITC"]), failingLoader);

    const state = store.getState();
    expect(state.layersStates[state.imagePanels[0]].channels["DAPI"]?.isVisible).toBe(false);
  });
});

describe("channel stats on load", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    vi.useFakeTimers();
  });

  const countingLoader = () => {
    const getRaster = vi.fn(async () => ({
      data: new Uint16Array(64 * 64).fill(1000),
      width: 64,
      height: 64,
    }));
    return { loader: mockLoader(getRaster), getRaster };
  };

  const firstSessionWithVisible = async (channels: string[]) => {
    const first = createViewerStore(STORE_KEY, "user-a");
    await loadImage(first, tenChannelImage);
    for (const channel of channels) {
      await first.getState().setChannelVisibility(channel as never, true);
    }
    await settle();
    flushPersistence();
  };

  test("a reload loads stats for every channel visible in the restored view", async () => {
    await firstSessionWithVisible(["Cy5", "Cy7"]);
    idb.entries.clear();

    const second = createViewerStore(STORE_KEY, "user-a");
    await loadImage(second, tenChannelImage);

    const { channels } = second.getState();
    for (const id of ["DAPI", "Cy5", "Cy7"]) {
      expect(channels[id].isInitialized).toBe(true);
    }
    expect(channels["FITC"].isInitialized).toBe(false);
  });

  test("a reload of an unchanged image serves visible stats from the cache, with no raster reads", async () => {
    await firstSessionWithVisible(["Cy5", "Cy7"]);

    const second = createViewerStore(STORE_KEY, "user-a");
    const { loader, getRaster } = countingLoader();
    await loadImage(second, tenChannelImage, loader);

    expect(getRaster).not.toHaveBeenCalled();
    expect(second.getState().channels["Cy5"].isInitialized).toBe(true);
  });

  test("a changed image fingerprint ignores the cache and reads the rasters again", async () => {
    await firstSessionWithVisible(["Cy5"]);

    const second = createViewerStore(STORE_KEY, "user-a");
    const { loader, getRaster } = countingLoader();
    const resized = {
      ...tenChannelImage,
      Pixels: { ...tenChannelImage.Pixels, SizeX: 4000 },
    } as Image;
    await loadImage(second, resized, loader);

    expect(getRaster).toHaveBeenCalledTimes(2);
  });

  test("a same-session reload of the same image keeps loaded stats without re-reading", async () => {
    const store = createViewerStore(STORE_KEY, "user-a");
    await loadImage(store, tenChannelImage);
    idb.entries.clear();

    const { loader, getRaster } = countingLoader();
    await loadImage(store, { ...tenChannelImage } as Image, loader);

    expect(store.getState().channels["DAPI"].isInitialized).toBe(true);
    expect(getRaster).not.toHaveBeenCalled();
  });

  test("concurrent stats requests for one channel share a single raster read", async () => {
    const store = createViewerStore(STORE_KEY, "user-a");
    const { loader, getRaster } = countingLoader();
    await loadImage(store, tenChannelImage, loader);
    getRaster.mockClear();

    await Promise.all([
      store.getState().initChannelStats("FITC"),
      store.getState().initChannelStats("FITC"),
    ]);

    expect(getRaster).toHaveBeenCalledTimes(1);
  });
});
