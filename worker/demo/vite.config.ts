import { readFileSync } from "node:fs";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, minifySync, type Plugin } from "vite";

/** Minifies static web and demo assets loaded via `?raw` at build time so the demo Worker ships compact assets. */
function minifyRawDemoAssets(): Plugin {
  const minifyCss = (css: string): string =>
    css
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\s+/g, " ")
      .replace(/\s*([{}:;,>])\s*/g, (m, ch) => (ch === ":" ? (m.startsWith(" ") && !m.endsWith(" ") ? " :" : ":") : ch))
      .replace(/;}/g, "}")
      .trim();

  return {
    name: "minify-raw-demo-assets",
    enforce: "pre",
    load(id) {
      if (!id.endsWith("?raw") || (!id.includes("/web/") && !id.includes("/demo/"))) return null;
      const file = id.slice(0, -4);
      let text = readFileSync(file, "utf8");
      if (file.endsWith(".js")) text = minifySync(file, text, { module: !file.endsWith("/sw.js") }).code;
      else if (file.endsWith(".css")) text = minifyCss(text);
      else if (file.endsWith(".html")) text = text.replace(/>\s+</g, "><").trim();
      else if (file.endsWith(".webmanifest")) text = JSON.stringify(JSON.parse(text));
      else return null;
      return `export default ${JSON.stringify(text)};`;
    },
  };
}

export default defineConfig({
  plugins: [minifyRawDemoAssets(), cloudflare()],
  build: {
    minify: true,
    sourcemap: false,
  },
});
