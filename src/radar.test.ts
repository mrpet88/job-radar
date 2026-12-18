import { test } from "node:test";
import assert from "node:assert/strict";
import type { Board, Job } from "./types.js";
import { trackRoles, migrateSeenHistory, carryForward, type RoleState } from "./roles.js";
import { normCompany, titleTokens, sameRole, emptyIndex, addBoard, checkAgainstEmployers } from "./verify.js";
import { shouldSkip, pruneReason, backoffDays } from "./boards.js";

const job = (over: Partial<Job> = {}): Job => ({
  id: "x", source: "adzuna", title: "Quality Platform Lead", company: "Vio",
  location: "Nederland", remote: false, url: "https://adzuna.example/1", tags: [], ...over,
});
const at = (iso: string) => new Date(`${iso}T12:00:00Z`);

// ── Fix 1: "new" means first sighting ──
test("a role never seen before is new", () => {
  const { sightings, state } = trackRoles([job()], {}, at("2026-12-18"));
  assert.equal(sightings.get("quality platform lead::vio")?.isNew, true);
  assert.deepEqual(state["quality platform lead::vio"], { first: "2026-12-18", last: "2026-12-18", listings: 1 });
});

test("a role missing for a day or two (source outage) is not new again", () => {
  const state: RoleState = { "quality platform lead::vio": { first: "2026-12-13", last: "2026-12-16", listings: 1 } };
  const s = trackRoles([job()], state, at("2026-12-18")).sightings.get("quality platform lead::vio")!;
  assert.equal(s.isNew, false);
  assert.equal(s.relistedAfterDays, undefined);
});

test("a role back after more than two weeks is relisted, and counts a listing", () => {
  const state: RoleState = { "quality platform lead::vio": { first: "2026-10-14", last: "2026-11-20", listings: 1 } };
  const r = trackRoles([job()], state, at("2026-12-18"));
  const s = r.sightings.get("quality platform lead::vio")!;
  assert.equal(s.isNew, false);
  assert.equal(s.relistedAfterDays, 28);
  assert.equal(r.state["quality platform lead::vio"].listings, 2);
  assert.equal(r.state["quality platform lead::vio"].first, "2026-10-14");
});

test("a continuously listed role never counts as a repost", () => {
  let state: RoleState = {};
  for (let d = 1; d <= 60; d++) {
    const now = new Date(Date.UTC(2026, 9, d, 12));
    state = trackRoles([job()], state, now).state;
  }
  assert.equal(state["quality platform lead::vio"].listings, 1);
});

test("roles unseen past the TTL are forgotten and come back as new", () => {
  const state: RoleState = { "quality platform lead::vio": { first: "2026-01-01", last: "2026-03-01", listings: 3 } };
  assert.equal(trackRoles([job()], state, at("2026-12-18")).sightings.get("quality platform lead::vio")?.isNew, true);
});

test("migration takes first sighting from seen-history and last from the previous run", () => {
  const s = migrateSeenHistory(
    { "quality platform lead::vio": ["2026-11-07", "2026-10-14"] },
    [job({ title: "QA Lead", company: "Acme" })], "2026-12-17T16:00:00Z");
  assert.deepEqual(s["quality platform lead::vio"], { first: "2026-10-14", last: "2026-11-07", listings: 1 });
  assert.deepEqual(s["qa lead::acme"], { first: "2026-12-17", last: "2026-12-17", listings: 1 });
});

// ── Fix 2: carry forward roles from failed sources ──
test("roles from a failed origin are carried for up to 3 days; others are not", () => {
  const now = Date.parse("2026-12-18T16:00:00Z");
  const prev = [
    job({ id: "a", origin: "adzuna:nl", lastSeenAt: "2026-12-17T16:00:00Z", isNew: true }),
    job({ id: "b", title: "QA Lead", origin: "adzuna:nl", lastSeenAt: "2026-12-14T16:00:00Z" }),   // too old
    job({ id: "c", title: "SDET", origin: "arbeitnow", lastSeenAt: "2026-12-17T16:00:00Z" }),      // source fine
    job({ id: "d", title: "Test Manager", origin: "adzuna:nl", lastSeenAt: "2026-12-17T16:00:00Z" }),
  ];
  const live = [job({ id: "z", source: "ashby", title: "Test Manager", origin: "ashby:vio:" })];  // d is live elsewhere
  const out = carryForward(prev, live, new Set(["adzuna:nl"]), 3, now);
  assert.deepEqual(out.map((j) => j.id), ["a"]);
  assert.equal(out[0].carried, true);
  assert.equal(out[0].isNew, false);
});

// ── Fix 3: aggregator roles vs the employer's own board ──
test("company names normalise across legal suffixes", () => {
  assert.equal(normCompany("ABN AMRO International Services B.V."), "abnamro");
  assert.equal(normCompany("Dropbox, Inc."), "dropbox");
  assert.equal(normCompany("Vio.com"), "vio");
});

test("aggregator-rewritten titles still match the employer's title", () => {
  assert.ok(sameRole(titleTokens("Senior QA Lead — IoT Automation & Playwright"), titleTokens("QA Lead")));
  assert.ok(sameRole(titleTokens("QA Automation Manager (m/f/d)"), titleTokens("QA Automation Manager")));
  assert.ok(!sameRole(titleTokens("Quality Platform Lead"), titleTokens("Senior Product Manager (Platform)")));
  assert.ok(!sameRole(titleTokens("QA Lead"), titleTokens("Data Lead")));
});

test("a role missing from the employer's complete board is flagged; a found one gets the employer link", () => {
  const index = emptyIndex();
  addBoard(index, [job({ source: "ashby", title: "Senior Product Manager (Platform)", url: "https://jobs.ashbyhq.com/vio/1" })], ["Vio"], true);
  addBoard(index, [job({ source: "recruitee", company: "DeepHealth", title: "QA Automation Manager", url: "https://deephealth.recruitee.com/o/qa" })], ["Deephealth"], true);
  const [vio, dh, other] = checkAgainstEmployers([
    job(),
    job({ company: "DeepHealth", title: "QA Automation Manager" }),
    job({ company: "Unknown BV", title: "QA Lead" }),
  ], index);
  assert.equal(vio.boardCheck, "not-on-employer-board");
  assert.equal(dh.boardCheck, "on-employer-board");
  assert.equal(dh.url, "https://deephealth.recruitee.com/o/qa");
  assert.equal(other.boardCheck, undefined);
});

test("an incomplete board (Workday cap) confirms roles but never rules one out", () => {
  const index = emptyIndex();
  addBoard(index, [job({ source: "workday", company: "Vio", title: "Something Else" })], ["Vio"], false);
  assert.equal(checkAgainstEmployers([job()], index)[0].boardCheck, undefined);
});

test("direct ATS roles are never checked", () => {
  const index = emptyIndex();
  addBoard(index, [job({ source: "ashby", title: "Other" })], ["Vio"], true);
  assert.equal(checkAgainstEmployers([job({ source: "ashby" })], index)[0].boardCheck, undefined);
});

// ── Fix 4: prune only boards that are really gone ──
const board = (over: Partial<Board> = {}): Board => ({ vendor: "ashby", token: "vio", firstSeen: "2026-07-01", ...over });
const NOW = Date.parse("2026-12-18T16:00:00Z");

test("transient failures never prune a board that worked recently", () => {
  assert.equal(pruneReason(board({ fails: 3, lastOk: "2026-12-15T16:00:00Z" }), false, NOW), undefined);
  assert.equal(pruneReason(board({ fails: 9, lastOk: "2026-10-01T00:00:00Z" }), false, NOW), undefined);
});

test("two 404s in a row prune and denylist; weeks of failures with no success abandon", () => {
  assert.equal(pruneReason(board({ fails: 2 }), true, NOW), "gone");
  assert.equal(pruneReason(board({ fails: 1 }), true, NOW), undefined);
  assert.equal(pruneReason(board({ fails: 10, lastOk: "2026-10-01T00:00:00Z" }), false, NOW), "abandoned");
});

test("failing boards back off 1, 2, 4, then 7 days", () => {
  assert.deepEqual([2, 3, 4, 5, 6, 9].map(backoffDays), [0, 1, 2, 4, 7, 7]);
  assert.equal(shouldSkip(board({ fails: 3, lastTry: "2026-12-18T04:00:00Z" }), NOW), true);
  assert.equal(shouldSkip(board({ fails: 3, lastTry: "2026-12-17T15:00:00Z" }), NOW), false);
  assert.equal(shouldSkip(board({ fails: 5, lastTry: "2026-12-16T16:00:00Z" }), NOW), true);
  assert.equal(shouldSkip(board({ fails: 2, lastTry: "2026-12-18T15:00:00Z" }), NOW), false);
});
