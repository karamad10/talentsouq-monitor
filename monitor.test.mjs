import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, needsRecheck, webhookIsUp } from "./monitor.mjs";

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

test("a new failure is checked again in the same run; one already announced isn't", () => {
  const bad = [{ name: "Website home", ok: false, detail: "HTTP 500" }];
  const first = decide({ checks: {} }, bad);
  assert.equal(needsRecheck(first), true);
  const second = decide(first.next, bad);
  assert.equal(second.down.length, 1);
  assert.equal(needsRecheck(second), false);
  assert.equal(needsRecheck(decide(second.next, bad)), false);
  assert.equal(needsRecheck(decide({ checks: {} }, [{ name: "Website home", ok: true }])), false);
});

test("a webhook is up only when the function itself refuses the unsigned call", () => {
  assert.equal(webhookIsUp(400, "bad signature: no header"), true);
  assert.equal(webhookIsUp(401, "bad signature"), true);
  assert.equal(webhookIsUp(401, '{"code":"UNAUTHORIZED_NO_AUTH_HEADER"}'), false);
  assert.equal(webhookIsUp(500, "not configured"), false);
  assert.equal(webhookIsUp(404, "not found"), false);
});
