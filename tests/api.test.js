import test from "node:test";
import assert from "node:assert/strict";
import { aliceResponse, fitAliceText, isSearchIntent, safeHistory, FREE_MODELS } from "../api/index.js";

test("Alice response envelope and 1024-character limit", () => {
  const r = aliceResponse("Привет", false, [{ role: "user", text: "тест" }]);
  assert.equal(r.version, "1.0");
  assert.equal(r.response.text, "Привет");
  assert.equal(r.session_state.history.length, 1);
  assert.ok(fitAliceText("слово ".repeat(300)).length <= 1024);
});
test("search intent catches abstract current-affairs questions", () => {
  for (const q of ["Как дела в Конго?", "Как настроение в Америке по поводу Трампа?", "Что происходит сейчас в мире?", "Новости сегодня"]) assert.equal(isSearchIntent(q), true, q);
  assert.equal(isSearchIntent("Расскажи сказку"), false);
});
test("history accepts assistant/model roles and limits history", () => {
  const items = Array.from({length:12}, (_,i)=>({role:i%2 ? "assistant":"user",text:String(i)}));
  const out = safeHistory(items);
  assert.equal(out.length,8);
  assert.equal(out[0].text,"4");
});
test("free model allowlist contains requested providers", () => {
  assert.ok(FREE_MODELS.nemotron.includes("nvidia/"));
  assert.ok(FREE_MODELS.gemma.includes("google/"));
  assert.ok(FREE_MODELS.glm.includes("z-ai/"));
});
test("GET health check does not expose secrets", async () => {
  const handler = (await import("../api/index.js")).default;
  let payload;
  const res = { status(){return this;}, json(x){payload=x;return x;} };
  await handler({method:"GET"},res);
  assert.equal(payload.ok,true);
  assert.equal("apiKey" in payload,false);
});
