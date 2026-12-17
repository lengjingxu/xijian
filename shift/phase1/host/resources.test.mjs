import test from "node:test";
import assert from "node:assert/strict";
import { createResources } from "./resources.mjs";

test("模拟 O5 抢占时不取帧，支持纯音频独立占用，释放旧租约不影响新实例", () => {
  const { capture, acquire } = createResources();
  const audio = acquire("audio", ["microphone", "speaker"]);
  assert.equal(acquire("other", ["speaker"]), null);
  assert.equal(acquire("o5", ["camera", "microphone", "speaker"]), null);
  assert.deepEqual(
    capture(() => ["frame"]),
    ["frame"],
  );
  audio();
  const video = acquire("o5", ["camera", "microphone", "speaker"]);
  audio();
  assert.equal(acquire("other", ["microphone"]), null);
  assert.deepEqual(
    capture(() => assert.fail("相机被占用")),
    [],
  );
  video();
  assert.throws(() =>
    capture(() => {
      throw Error("offline");
    }),
  );
  assert.ok(acquire("model", ["camera"]));
});
