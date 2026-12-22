import { test } from "node:test";
import assert from "node:assert/strict";
import { decide } from "./monitor.mjs";

const ok = (name) => ({ name, ok: true, detail: "" });
const bad = (name) => ({ name, ok: false, detail: "broken" });

test("one failure is held back, the second in a row alerts", () => {
  let s = { checks: {} };
  let d = decide(s, [bad("Website home")], "t1");
  assert.equal(d.down.length, 0);
  d = decide(d.next, [bad("Website home")], "t2");
  assert.deepEqual(d.down.map((r) => r.name), ["Website home"]);
  assert.equal(d.next.checks["Website home"].since, "t1");
});

test("a still-failing check alerts only once", () => {
  let d = decide({ checks: {} }, [bad("x")]);
  d = decide(d.next, [bad("x")]);
  d = decide(d.next, [bad("x")]);
  assert.equal(d.down.length, 0);
});

test("recovery is announced only for checks that alerted", () => {
  let d = decide({ checks: {} }, [bad("blip"), bad("real")]);
  d = decide(d.next, [ok("blip"), bad("real")]);
  assert.equal(d.up.length, 0);
  d = decide(d.next, [ok("real")]);
  assert.deepEqual(d.up.map((r) => r.name), ["real"]);
  assert.deepEqual(d.next.checks, {});
});
