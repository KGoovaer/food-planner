import { test } from "node:test";
import assert from "node:assert/strict";
import { pickRandom } from "../web/random.js";

const r = (id: number, next: string | null = null) => ({ id, planned: next ? { next, last: null } : null });
const fixed = (value: number) => () => value;

test("nothing to pick from an empty list", () => {
  assert.equal(pickRandom([]), null);
});

test("picks across the whole list", () => {
  const list = [r(1), r(2), r(3)];
  assert.equal(pickRandom(list, { random: fixed(0) })?.id, 1);
  assert.equal(pickRandom(list, { random: fixed(0.5) })?.id, 2);
  assert.equal(pickRandom(list, { random: fixed(0.999) })?.id, 3);
});

test("another one never repeats the previous pick", () => {
  const list = [r(1), r(2)];
  for (const v of [0, 0.5, 0.999]) assert.equal(pickRandom(list, { previousId: 1, random: fixed(v) })?.id, 2);
});

test("a single match is still picked again", () => {
  assert.equal(pickRandom([r(7)], { previousId: 7 })?.id, 7);
});

test("recipes already planned ahead only when nothing else matches", () => {
  const list = [r(1, "2026-12-31"), r(2), r(3, "2027-01-02")];
  for (const v of [0, 0.5, 0.999]) assert.equal(pickRandom(list, { random: fixed(v) })?.id, 2);
  assert.equal(pickRandom([r(1, "2026-12-31"), r(3, "2027-01-02")], { previousId: 1, random: fixed(0) })?.id, 3);
});
