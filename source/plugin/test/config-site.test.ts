import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, DEFAULT_SITE_URL, isLocalSite, loadConfig, releaseSiteUrl, saveConfig } from "../src/config.ts";

test("local addresses are recognised", () => {
  for (const u of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000", "http://app.localhost"]) assert.ok(isLocalSite(u), u);
  for (const u of ["https://tracklimits.live", "https://staging.example.com", "not a url"]) assert.ok(!isLocalSite(u), u);
});

test("a release build ignores a leftover development siteUrl", () => {
  assert.equal(releaseSiteUrl("http://localhost:3000", "https://tracklimits.live", undefined), "https://tracklimits.live");
});

test("...but keeps it when deliberately chosen, or when it isn't a local address", () => {
  assert.equal(releaseSiteUrl("http://localhost:3000", "https://tracklimits.live", "http://localhost:3000"), null, "TRACKLIMITS_URL set");
  assert.equal(releaseSiteUrl("http://localhost:3000", undefined, undefined), null, "running from source");
  assert.equal(releaseSiteUrl("https://staging.example.com", "https://tracklimits.live", undefined), null, "a real other site");
  assert.equal(releaseSiteUrl("http://localhost:3000", "http://localhost:3000", undefined), null, "a local test build");
});

test("saveConfig leaves out siteUrl when it's the built-in address", () => {
  const dir = mkdtempSync(join(tmpdir(), "tl-config-"));
  const path = join(dir, "config.json");
  saveConfig(path, { ...DEFAULT_CONFIG });
  assert.ok(!("siteUrl" in JSON.parse(readFileSync(path, "utf8"))));
  assert.equal(loadConfig(path).config.siteUrl, DEFAULT_SITE_URL);

  saveConfig(path, { ...DEFAULT_CONFIG, siteUrl: "https://staging.example.com" });
  assert.equal(JSON.parse(readFileSync(path, "utf8")).siteUrl, "https://staging.example.com");
  assert.equal(loadConfig(path).config.siteUrl, "https://staging.example.com");

  writeFileSync(path, JSON.stringify({ siteUrl: "http://localhost:3000" }));
  const r = loadConfig(path);
  assert.equal(r.siteUrlReplaced, undefined, "from source there is no built address to switch to");
});
