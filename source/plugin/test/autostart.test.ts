import assert from "node:assert/strict";
import { test } from "node:test";
import { linuxUnit, windowsRunArgs } from "../src/autostart.ts";
import { PACKAGED, SETUP_COMMAND } from "../src/runtime.ts";

test("Windows sign-in entry uses the per-user Run key (no admin), quotes the exe path and starts in the background", () => {
  const args = windowsRunArgs("C:\\Users\\me\\Downloads\\TrackLimits (1).exe");
  assert.deepEqual(args, [
    "add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
    "/v", "Track Limits", "/t", "REG_SZ", "/d", '"C:\\Users\\me\\Downloads\\TrackLimits (1).exe" --background', "/f",
  ]);
});

test("Linux service runs the binary from its own folder and restarts on failure", () => {
  const unit = linuxUnit("/opt/tracklimits/tracklimits", "/opt/tracklimits");
  assert.match(unit, /^ExecStart=\/opt\/tracklimits\/tracklimits$/m);
  assert.match(unit, /^WorkingDirectory=\/opt\/tracklimits$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test("running from source names the npm command", () => {
  assert.equal(PACKAGED, false);
  assert.equal(SETUP_COMMAND, "npm run setup");
});
