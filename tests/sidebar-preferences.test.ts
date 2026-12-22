import { test } from "node:test";
import assert from "node:assert/strict";
import { activeSidebarIds, moveSidebarTab, normalizeSidebarPreferences, selectedSidebarIds, sidebarTabs } from "../src/reader-tools/sidebar-preferences.js";

test("defaults and legacy records retain at most four selections, in their saved order", () => {
  assert.deepEqual(normalizeSidebarPreferences(null), {
    order: ["outline", "notes", "links", "history", "translation"], hidden: ["translation"], recordHistory: false,
  });
  const legacy = normalizeSidebarPreferences({ order: ["history", "history", "unknown", "links", "translation"], hidden: [4], recordHistory: true });
  assert.deepEqual(legacy, {
    order: ["history", "links", "translation", "outline", "notes"], hidden: ["notes"], recordHistory: true,
  });
  assert.deepEqual(normalizeSidebarPreferences(legacy), legacy);
  assert.deepEqual(selectedSidebarIds(legacy), ["history", "links", "translation", "outline"]);
});

test("reorder moves across the rendered neighbors, not hidden or unavailable rows", () => {
  const prefs = normalizeSidebarPreferences({ order: ["notes", "translation", "links", "history", "outline"], hidden: ["translation"], recordHistory: false });
  const active = activeSidebarIds(prefs, false, false, true);
  assert.deepEqual(active, ["notes", "outline"]);
  assert.equal(moveSidebarTab(prefs, active, "translation", 1), null);
  const moved = moveSidebarTab(prefs, active, "outline", -1)!;
  assert.deepEqual(sidebarTabs(moved, ["translation"], false, false).visible, ["outline", "notes"]);
  assert.deepEqual(moved.order, ["outline", "translation", "links", "history", "notes"]);
  assert.deepEqual(moved.hidden, prefs.hidden);
});

test("third-party tools beyond the four visible tabs remain accessible in overflow", () => {
  const prefs = normalizeSidebarPreferences(null);
  assert.deepEqual(sidebarTabs(prefs, ["translation", "io.example.reader"], true, true), {
    visible: ["outline", "notes", "links", "history"], overflow: ["io.example.reader"],
  });
  assert.deepEqual(sidebarTabs(prefs, ["io.example.reader"], false, false), {
    visible: ["outline", "notes", "io.example.reader"], overflow: [],
  });
});
