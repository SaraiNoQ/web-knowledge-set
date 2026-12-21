import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSidebarPreferences, sidebarTabIds } from "../src/reader-tools/sidebar-preferences.js";

test("sidebar defaults are safe; unknown and duplicate IDs cannot produce duplicate tabs", () => {
  assert.deepEqual(normalizeSidebarPreferences(null), {
    order: ["outline", "notes", "links", "history", "translation"], hidden: [], recordHistory: false,
  });
  assert.deepEqual(normalizeSidebarPreferences({ order: ["history", "history", "unknown", "links"], hidden: ["notes", "notes", 4], recordHistory: true }), {
    order: ["history", "links", "outline", "notes", "translation"], hidden: ["notes"], recordHistory: true,
  });
});

test("enabled external plugin panels remain reachable alongside configured built-ins", () => {
  const prefs = normalizeSidebarPreferences({ order: ["notes", "translation"], hidden: ["outline", "translation"] });
  assert.deepEqual(sidebarTabIds(prefs, ["translation", "io.example.reader"], false, false), ["notes", "io.example.reader"]);
});
