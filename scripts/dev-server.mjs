#!/usr/bin/env node
/**
 * Zero-dependency local HTTP dev server for previewing `_site/` (builds first if needed).
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const PORT = Number(process.env.PORT) || 4173;
const SITE_DIR = path.resolve(process.cwd(), "_site");

if (!fs.existsSync(path.join(SITE_DIR, "index.html"))) {
  execFileSync(process.execPath, [path.resolve(process.cwd(), "scripts/build-site.mjs")], {
    stdio: "inherit",
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const server = http.createServer((req, res) => {
  const urlPath = new URL(req.url || "/", `http://localhost:${PORT}`).pathname;
  const relPath = urlPath === "/" ? "/index.html" : urlPath;
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(SITE_DIR, safePath);

  if (!filePath.startsWith(SITE_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Quota Dashboard dev server listening at http://localhost:${PORT}`);
});
