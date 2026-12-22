import test from "node:test";
import assert from "node:assert/strict";
import { serve } from "./server.mjs";
import { managerView } from "./view.mjs";

const receipt = {
  runId: "one",
  adviceId: "A",
  cycle: "L1",
  version: 1,
  occupancy: "O1",
  bindingRev: 1,
};
const card = {
  ...receipt,
  tableKey: "T1",
  audience: "manager_only",
  action: "welcome",
  expiresAt: 50,
  evidence: ["E1"],
};
const state = {
  now: 10,
  snapshot: {
    tables: { T1: card },
    cycles: { L1: { ...card, raw: "private" } },
  },
  agent: { advice: [card], reviews: [], receipts: [], changes: [] },
};

test("店长只接收白名单字段，旧版、过期及非店长建议不显示", () => {
  const show = (patch) =>
    managerView(
      { ...state, agent: { ...state.agent, advice: [{ ...card, ...patch }] } },
      "one",
    );
  assert.equal(show({}).advice.length, 1);
  assert.ok(!JSON.stringify(show({})).includes("private"));
  for (const patch of [
    { occupancy: "old" },
    { bindingRev: 2 },
    { cycle: "other" },
    { audience: "public" },
    { action: "apply" },
    { expiresAt: 10 },
  ])
    assert.deepEqual(show(patch).advice, []);
});

test("离线店长端的人脸提示：只透出回头客摘要，不改变建议与白名单字段", () => {
  const withFace = managerView(state, "one", {
    faceOf: () => ({
      personId: "V2",
      score: 0.9412,
      isReturning: true,
      visitCount: 3,
      label: "回头客 第 3 次到访",
      embedding: [1, 0, 0],
      extra: "private",
    }),
  });
  const card = withFace.advice[0];
  assert.equal(card.action, "welcome");
  assert.equal(card.face.personId, "V2");
  assert.equal(card.face.isReturning, true);
  assert.equal(card.face.visitCount, 3);
  assert.equal(card.face.score, 0.941);
  assert.equal(card.face.label, "回头客 第 3 次到访");
  assert.ok(!JSON.stringify(withFace).includes("embedding"));
  assert.ok(!JSON.stringify(withFace).includes("private"));
  assert.equal("face" in managerView(state, "one").advice[0], false);
  const errorSafe = managerView(state, "one", {
    faceOf: () => {
      throw Error("face store broken");
    },
  });
  assert.equal("face" in errorSafe.advice[0], false);
  assert.equal(errorSafe.advice[0].action, "welcome");
});

test("一次性登录、来源、到期与回执约束，预览不执行推理或写操作", async (context) => {
  let now = 0,
    acks = 0,
    commands = 0;
  const server = await serve(
    {
      view: () => managerView(state, "one"),
      command: () => commands++,
      ack: (input) => {
        acks++;
        return { status: input.version === 1 ? "accepted" : "expired" };
      },
    },
    { clock: () => now },
  );
  context.after(() => server.close());
  const { origin, hash } = new URL(server.url);
  const send = (path, token, body, source = origin) =>
    fetch(origin + path, {
      method: body ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json",
        Origin: source,
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
  assert.equal((await send("/view", "guest")).status, 401);
  const invite = hash.slice(1);
  const { session } = await (await send("/login", invite, {})).json();
  assert.ok(session);
  assert.equal((await send("/login", invite, {})).status, 401);
  for (const path of [
    "/apply",
    "/api",
    "/review",
    "/assess/T01",
    "/events",
    "/confirm",
    "/changes",
    "/review/v1-0/run",
    "/../data",
  ]) {
    for (const body of [undefined, {}])
      assert.equal((await send(path, session, body)).status, 404);
  }
  for (let count = 0; count < 3; count++)
    assert.equal((await send("/view", session)).status, 200);
  assert.equal(
    (await send("/clock", session, { command: "clean" })).status,
    400,
  );
  assert.equal(
    (await send("/ack", session, { ...receipt, role: "manager" })).status,
    400,
  );
  assert.equal(
    (await send("/ack", session, receipt, "http://localhost")).status,
    403,
  );
  assert.deepEqual([acks, commands], [0, 0]);
  assert.equal((await send("/ack", session, receipt)).status, 200);
  assert.equal(
    (await send("/ack", session, { ...receipt, version: 0 })).status,
    409,
  );
  now += 3600000;
  assert.equal((await send("/view", session)).status, 401);
  assert.equal((await send("/ack", session, receipt)).status, 401);
  assert.equal(acks, 2);
});
