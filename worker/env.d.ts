// Supplements wrangler-generated Cloudflare.Env (worker-configuration.d.ts)
// with optional runtime secrets set via `wrangler secret put`.
declare namespace Cloudflare {
  interface Env {
    WASM_VS_JS_REPORTER_TOKEN?: string;
    /** The password for /_fabric/admin, which does not exist without it. */
    FABRIC_OWNER_TOKEN?: string;
  }
}
