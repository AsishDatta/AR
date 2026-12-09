import { defineConfig } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { bridgeProxyPlugin } from "./server/bridgeProxy.js";

// WebXR requires a secure context (HTTPS or localhost).
// The hologram bridge is plain HTTP, so /api/bridge proxies it on this origin.
// Vercel pages call this proxy through the public tunnel, so /api/bridge allows that origin.
export default defineConfig({
  plugins: [basicSsl(), bridgeProxyPlugin()],
  server: {
    host: true,
    port: 5173,
    https: true,
  },
  preview: {
    host: true,
    port: 5173,
    https: true,
  },
});
