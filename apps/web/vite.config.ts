import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The UI and the API are served from one origin (the dev server proxies /v1), so the session cookie is sent
// with EventSource requests, which cannot carry an Authorization header.
export default defineConfig({
  envDir: "../../infra",
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: { "/v1": { target: process.env.API_URL ?? "http://localhost:3001", changeOrigin: false } },
  },
});
