// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - TanStack devtools (dev-only, first), tanstackStart, viteReact, tailwindcss, tsConfigPaths,
//     nitro (build-only using cloudflare as a default target), VITE_* env injection, @ path alias,
//     React/TanStack dedupe, error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";

const evmRpcTarget =
  process.env.VITE_EVM_RPC_PROXY_TARGET ||
  process.env.VITE_EVM_RPC_URL ||
  "https://test.chain.opentensor.ai";

export default defineConfig({
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
  vite: {
    server: {
      proxy: {
        // Browser talks to same-origin /evm-rpc; Vite forwards to Subtensor EVM.
        // Avoids CORS + "Failed to fetch" when the public RPC rate-limits raw browser calls.
        "/evm-rpc": {
          target: evmRpcTarget,
          changeOrigin: true,
          secure: true,
          rewrite: (path) => path.replace(/^\/evm-rpc/, "") || "/",
        },
      },
    },
  },
});
