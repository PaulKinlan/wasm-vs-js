// Supplements wrangler-generated Cloudflare.Env (worker-configuration.d.ts)
// with optional runtime secrets set via `wrangler secret put`.
declare namespace Cloudflare {
  interface Env {
    WASM_VS_JS_REPORTER_TOKEN?: string;
    /** Secrets: the Cloudflare Access application on /_fabric/admin, which does not exist without them. */
    ACCESS_TEAM_DOMAIN?: string;
    ACCESS_AUD?: string;
  }
}
