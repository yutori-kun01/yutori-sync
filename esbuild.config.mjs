import esbuild from "esbuild";
import { readdirSync } from "fs";

const mode = process.argv[2];

if (mode === "test" || mode === "live") {
  const entries = mode === "live" ? ["test/live.ts"] : readdirSync("test").filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f}`);
  await esbuild.build({
    entryPoints: entries,
    bundle: true,
    platform: "node",
    format: "esm",
    outdir: "test-dist",
    outExtension: { ".js": ".mjs" },
    logLevel: "info",
  });
} else {
  const ctx = await esbuild.context({
    entryPoints: ["src/main.ts"],
    bundle: true,
    external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
    format: "cjs",
    target: "es2020",
    platform: "browser",
    sourcemap: mode === "production" ? false : "inline",
    treeShaking: true,
    outfile: "main.js",
    logLevel: "info",
  });
  if (mode === "production") { await ctx.rebuild(); await ctx.dispose(); }
  else { await ctx.watch(); }
}
