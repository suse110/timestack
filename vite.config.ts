import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 固定端口，和 tauri.conf.json 的 devUrl 对应；被占用时直接报错而不是悄悄换端口
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 5179, strictPort: true, host: "127.0.0.1" },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: ["es2020", "chrome105", "safari14"],
  },
});
