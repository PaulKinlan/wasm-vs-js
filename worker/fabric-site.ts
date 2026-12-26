// What /_fabric says about this site. The protocol itself is worker/fabric.ts.

import type { FabricSite } from "./fabric.ts";

export const WASM_VS_JS_FABRIC: FabricSite = {
  name: "Wasm vs JavaScript",
  about: "Wasm vs JavaScript runs the same benchmarks in JavaScript and WebAssembly in the " +
    "visitor's browser, and publishes the source, builds and stored runs.",
  licence: "MIT",
  fork: `Run your own copy of Wasm vs JavaScript (MIT)

  git clone https://github.com/PaulKinlan/wasm-vs-js
  cd wasm-vs-js
  npm ci
  npm run build
  npm run db:migrate:local
  npm run dev

To deploy it to your own Cloudflare account, change these in wrangler.jsonc, then run
npm run deploy:
  - name: your Worker's name
  - routes: remove it, or use your own domain
  - d1_databases: the name and id from "npx wrangler d1 create <name>"
Then run npx wrangler d1 migrations apply <name> --remote.`,
  data: {
    description: "The benchmark catalogue, and the benchmark runs stored so far.",
    links: {
      catalog: "/data/catalog.json",
      benchmarks: "/data/benchmarks.json",
      runs: "/v1/runs",
    },
  },
  examplePath: "worker/index.ts",
};
