// Loads libolm. In Cloudflare Workers the .wasm file must be imported as a
// precompiled WebAssembly.Module (runtime compilation is not allowed), so the
// worker passes it in. In Node (tests) libolm reads olm.wasm from disk itself.
import Olm from "@matrix-org/olm";

let ready;

export function initOlm(wasmModule) {
  if (!ready) {
    // libolm picks its random source from `window.crypto` when `window` exists.
    if (typeof globalThis.window === "undefined") globalThis.window = { crypto: globalThis.crypto };
    // Newer Workers runtimes expose a Node-like `process`, which makes libolm take
    // its Node code path; that path only needs __dirname to exist.
    if (wasmModule && typeof globalThis.__dirname === "undefined") globalThis.__dirname = "/";
    const opts = wasmModule
      ? {
          instantiateWasm(imports, done) {
            WebAssembly.instantiate(wasmModule, imports).then((inst) => done(inst));
            return {};
          },
        }
      : undefined;
    // libolm assigns a global OLM_OPTIONS; in strict-mode bundles it must exist first.
    globalThis.OLM_OPTIONS = opts;
    ready = Olm.init().then(() => Olm);
  }
  return ready;
}
