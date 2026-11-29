import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

const manifestPath = path.resolve(__dirname, "worker/static-routes.manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
  routes: [string, string, string][];
};
const routeToFile = new Map<string, string>(
  manifest.routes.map(([route, rel]) => [route, path.resolve(__dirname, rel)]),
);

export default defineConfig({
  publicDir: false,
  plugins: [
    {
      name: "wasm-vs-js-static-route-resolver",
      resolveId(source) {
        if (source.startsWith("/") && routeToFile.has(source)) {
          return routeToFile.get(source);
        }
        return null;
      },
    },
  ],
  test: {
    environment: "node",
    include: ["tests-node/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
