import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";

import { cytarioPlugins } from "./vite-plugins/cytario-plugins.js";
import { buildLocalDevelopmentConfig, parseCytarioLocalPaths } from "./vite-plugins/local-paths.js";

const localPaths = parseCytarioLocalPaths(process.env.CYTARIO_LOCAL_PATHS);

const missingEntryPoints = Object.entries(localPaths)
  .filter(([, directory]) => !existsSync(resolve(directory, "src/index.ts")))
  .map(([packageName, directory]) => `${packageName} → ${directory}/src/index.ts`);
if (missingEntryPoints.length > 0) {
  throw new Error(
    `CYTARIO_LOCAL_PATHS targets without src/index.ts: ${missingEntryPoints.join(", ")}`,
  );
}

const localDevelopment = buildLocalDevelopmentConfig(localPaths);

export default defineConfig({
  plugins: [cytarioPlugins(), tailwindcss(), reactRouter()],

  define: {
    __BUILD_ID__: JSON.stringify(new Date().toISOString()),
  },

  resolve: {
    tsconfigPaths: true,
    // The tarball install runs `cytario-web build` from a consumer's
    // node_modules — vite 8's native tsconfig resolution does not pick up
    // the package's own tsconfig there, so the `~/*` alias needs an explicit
    // entry to keep resolving for downstream builds.
    alias: {
      "~": resolve(__dirname, "app"),
    },
    ...localDevelopment.resolve,
    // A file:-linked plugin (local harness, paired CI) resolves its own
    // @cytario/design from its own node_modules, whose react-aria-components
    // import then resolves to a second physical copy — two overlay stacks,
    // each ariaHideOutside pass inerts "everything outside my modal", so two
    // stacked modals (a plugin dialog + the host storage picker) both end up
    // inert with focus dead on <body>. Pin the shared runtime singletons to
    // this app's copies regardless of which node_modules tree they resolve
    // from; an npm-registry layout is a single tree already, so this is a
    // no-op there. The scoped @deck.gl family joins them: deck.gl rejects
    // duplicate versions at runtime, and a file:-linked ee assembly can
    // resolve a plugin's nested @deck.gl to a newer patch than the host's
    // pin. Bare `deck.gl` stays out — this app installs only the scoped
    // packages, and a plugin dist that externalizes the meta-package (the
    // spatialdata viewer) must keep resolving it from its own tree.
    dedupe: [
      "react",
      "react-dom",
      "react-aria-components",
      "@deck.gl/core",
      "@deck.gl/extensions",
      "@deck.gl/geo-layers",
      "@deck.gl/layers",
      "@deck.gl/mesh-layers",
      "@deck.gl/react",
      "@deck.gl/widgets",
      ...(localDevelopment.resolve?.dedupe ?? []),
    ],
  },

  optimizeDeps: {
    include: ["@codemirror/lang-json", "@codemirror/lang-yaml", "@uiw/react-codemirror"],
    exclude: localDevelopment.optimizeDepsExclude,
  },
  ssr: {
    noExternal: localDevelopment.ssrNoExternal,
  },
  server: {
    port: 3000,
    fs: {
      allow: [".", ...localDevelopment.serverFsAllow],
    },
  },

  build: {
    target: ["chrome89", "firefox89", "safari15", "edge89"],
  },
});
