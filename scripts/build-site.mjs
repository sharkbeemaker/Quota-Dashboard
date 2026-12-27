#!/usr/bin/env node
/**
 * Builds the static GitHub Pages bundle into `_site/`.
 * Copies `web/` assets + `data/` (excluding internal `notify-state.json`).
 * If no `data/meta.json` exists yet, generates demo preview data automatically so the site is immediately functional.
 */

import fs from "node:fs";
import path from "node:path";
import { createDemoHistory, createDemoSnapshot } from "./lib/demo-data.mjs";
import { encryptJsonPayload } from "./lib/crypto.mjs";

const rootDir = process.cwd();
const webDir = path.join(rootDir, "web");
const dataDir = path.join(rootDir, "data");
const outDir = path.join(rootDir, "_site");

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
copyRecursive(webDir, outDir);

// Disable Jekyll processing on GitHub Pages
fs.writeFileSync(path.join(outDir, ".nojekyll"), "", "utf8");

const outDataDir = path.join(outDir, "data");
fs.mkdirSync(outDataDir, { recursive: true });

const hasRealData = fs.existsSync(path.join(dataDir, "meta.json"));
if (hasRealData) {
  const allowedFiles = [
    "meta.json",
    "quota.json",
    "history.json",
    "status-card.png",
    "quota.enc.json",
    "history.enc.json",
    "status-card.enc.json",
  ];
  for (const name of allowedFiles) {
    const srcFile = path.join(dataDir, name);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(outDataDir, name));
    }
  }
  console.log(`[build:site] Bundled static site + existing data from ${dataDir} -> ${outDir}`);
} else {
  const now = new Date();
  const snapshot = createDemoSnapshot(now);
  const history = createDemoHistory(now);
  const passphrase = (process.env.DASHBOARD_PASSPHRASE || "").trim();

  const meta = {
    schemaVersion: 1,
    encrypted: Boolean(passphrase),
    demo: true,
    generatedAt: snapshot.generatedAt,
    configuredCount: snapshot.summary.configuredCount,
  };
  fs.writeFileSync(path.join(outDataDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");

  if (passphrase) {
    fs.writeFileSync(path.join(outDataDir, "quota.enc.json"), JSON.stringify(encryptJsonPayload(snapshot, passphrase)) + "\n", "utf8");
    fs.writeFileSync(path.join(outDataDir, "history.enc.json"), JSON.stringify(encryptJsonPayload(history, passphrase)) + "\n", "utf8");
  } else {
    fs.writeFileSync(path.join(outDataDir, "quota.json"), JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(outDataDir, "history.json"), JSON.stringify(history, null, 2) + "\n", "utf8");
  }
  console.log(`[build:site] Bundled static site + fresh demo preview data -> ${outDir}`);
}
