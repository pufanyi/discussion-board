import preact from "@preact/preset-vite";
import { defineConfig, type ProxyOptions } from "vite";

// `pnpm dev:web` serves the UI with hot reload and forwards API calls to `wrangler dev` on :8799.
// The Origin header is rewritten so the Worker's same-origin check accepts proxied requests.
const worker = "http://127.0.0.1:8799";
const proxy: ProxyOptions = {
  target: worker,
  changeOrigin: true,
  configure: (p) => {
    p.on("proxyReq", (req) => req.setHeader("origin", worker));
    p.on("proxyReqWs", (req) => req.setHeader("origin", worker));
  },
};

export default defineConfig({
  root: "web",
  plugins: [preact()],
  build: { outDir: "../public", emptyOutDir: true, sourcemap: true },
  server: { proxy: { "/api": { ...proxy, ws: true }, "/auth": proxy } },
});
