import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSidebarPreferences } from "../src/reader-tools/sidebar-preferences.js";

test("sidebar defaults are safe; unknown and duplicate IDs cannot produce duplicate tabs", () => {
  assert.deepEqual(normalizeSidebarPreferences(null), {
    order: ["outline", "notes", "links", "history", "translation"], hidden: [], recordHistory: false,
  });
  assert.deepEqual(normalizeSidebarPreferences({ order: ["history", "history", "unknown", "links"], hidden: ["notes", "notes", 4], recordHistory: true }), {
    order: ["history", "links", "outline", "notes", "translation"], hidden: ["notes"], recordHistory: true,
  });
});
