import { serverV1 } from "./v1.js";
import { setupV2 } from "./v2.js";

/**
 * One entry for OpenCode V2 (reads `id` + `setup`) and OpenCode V1 / Kilo Code (calls `server`).
 * Dual-export pattern: https://opencode.ai/docs/build/plugins/migrate-v1.md#support-v1-and-v2-from-one-package
 * `Plugin.define` is an identity function, so the plain object needs no runtime dependency.
 */
const plugin = {
  id: "memcontext",
  setup: setupV2,
  server: serverV1,
};

export default plugin;
