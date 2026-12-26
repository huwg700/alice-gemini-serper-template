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
  assert.equal(isSearchIntent("Как американцы относятся к Трампу?"), true);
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

const { askHeli, extractContent, getRuntimeBudget, default: handler } = await import("../api/index.js");

test("extracts visible text from strings, text objects, nested parts and arrays", () => {
  assert.equal(extractContent("Ответ"), "Ответ");
  assert.equal(extractContent({text: "Ответ"}), "Ответ");
  assert.equal(extractContent({text: {value: "Ответ"}}), "Ответ");
  assert.equal(extractContent({type: "text", value: "Ответ"}), "Ответ");
  assert.equal(extractContent({parts: [{type: "text", text: "Первое."}, {type: "output_text", text: "Второе."}]}), "Первое. Второе.");
  assert.equal(extractContent([{type: "reasoning", text: "secret"}, {type: "text", text: "Ответ"}]), "Ответ");
  assert.equal(extractContent({reasoning: "secret", content: {text: "Ответ"}}), "Ответ");
  assert.equal(extractContent({type: "reasoning", text: "secret"}), "");
  assert.equal(extractContent({reasoning: "secret", refusal: "secret", unknown: "secret"}), "");
  assert.equal(extractContent(null), "");
});

async function mockHeli(t, data, status = 200) {
  const previousKey = process.env.HELI_API_KEY;
  const previousModel = process.env.HELI_MODEL;
  process.env.HELI_API_KEY = "secret-api-key";
  process.env.HELI_MODEL = FREE_MODELS.nemotron;
  t.after(() => {
    if (previousKey == null) delete process.env.HELI_API_KEY; else process.env.HELI_API_KEY = previousKey;
    if (previousModel == null) delete process.env.HELI_MODEL; else process.env.HELI_MODEL = previousModel;
  });
  const captured = { logs: [] };
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    captured.request = JSON.parse(options.body);
    return new Response(JSON.stringify(data), {status, headers: {"Content-Type": "application/json", "X-Heli-Cost-Rub": "0"}});
  });
  t.mock.method(console, "info", (...args) => captured.logs.push(args.join(" ")));
  t.mock.method(console, "warn", (...args) => captured.logs.push(args.join(" ")));
  return captured;
}

test("Nemotron sends 512 and reasoning none, returns nested text and logs only shape/counts", async t => {
  const captured = await mockHeli(t, {
    id: "private-id", choices: [{finish_reason: "stop", message: {
      role: "assistant", content: {text: {value: "В часе 60 минут."}, "secret-arbitrary-key": "private-value"},
      reasoning: "private-reasoning", reasoning_details: [{text: "private-detail"}]
    }}], usage: {prompt_tokens: 241, completion_tokens: 20, total_tokens: 261, completion_tokens_details: {reasoning_tokens: 0}}
  });
  const result = await askHeli("private-user-prompt", [], "", 2700);
  assert.equal(captured.request.max_tokens, 256);
  assert.deepEqual(captured.request.reasoning, {effort: "none"});
  assert.equal("chat_template_kwargs" in captured.request, false);
  assert.equal(result.answer, "В часе 60 минут.");
  assert.equal(result.diagnostics.content_type, "object");
  assert.equal(result.diagnostics.content_unknown_key_count, 1);
  assert.equal(result.diagnostics.finish_reason, "stop");
  assert.equal(result.diagnostics.usage.reasoning_tokens, 0);
  assert.equal(result.costRub, "0");
  assert.doesNotMatch(captured.logs.join(" "), /private-|secret-|В часе/);
});

test("old failure shape is distinguished from an object and reasoning is not returned", async t => {
  const captured = await mockHeli(t, {choices:[{finish_reason:"length", message:{content:null,reasoning:"r".repeat(1316)}}], usage:{prompt_tokens:241,completion_tokens:320}});
  await assert.rejects(askHeli("private-user-prompt", [], "", 2700), e => {
    assert.equal(e.message, "HELI_EMPTY_RESPONSE");
    assert.equal(e.diagnostics.finish_reason, "length");
    assert.equal(e.diagnostics.content_type, "null");
    assert.equal(e.diagnostics.content_chars, null);
    assert.equal(e.diagnostics.reasoning_chars, 1316);
    assert.equal(e.diagnostics.usage.completion_tokens, 320);
    return true;
  });
  assert.doesNotMatch(captured.logs.join(" "), /private-user-prompt|rrrrrrrr/);
});

test("HTTP rejection of reasoning setting remains visible without echoing provider message", async t => {
  const captured = await mockHeli(t, {error:{message:"private-user-prompt secret-api-key", code:"private-code"}}, 400);
  await assert.rejects(askHeli("private-user-prompt", [], "", 2700), e => {
    assert.equal(e.message, "HELI_MODEL_OR_REQUEST");
    assert.equal(e.diagnostics.http_status, 400);
    return true;
  });
  assert.doesNotMatch(captured.logs.join(" "), /private-|secret-/);
});

test("unrelated free model options stay unchanged", async t => {
  const captured = await mockHeli(t, {choices:[{finish_reason:"stop",message:{content:"Ответ"}}]});
  process.env.HELI_MODEL = FREE_MODELS.gemma;
  await askHeli("Вопрос", [], "", 2700);
  assert.equal(captured.request.max_tokens, 256);
  assert.equal("reasoning" in captured.request, false);
});

test("extended budget is only explicitly requested in Preview and never with Alice session/meta", t => {
  const previousEnv = process.env.VERCEL_ENV;
  const previousMode = process.env.HELI_DIAGNOSTIC_MODE;
  t.after(() => {
    if (previousEnv == null) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = previousEnv;
    if (previousMode == null) delete process.env.HELI_DIAGNOSTIC_MODE; else process.env.HELI_DIAGNOSTIC_MODE = previousMode;
  });
  process.env.VERCEL_ENV = "preview";
  process.env.HELI_DIAGNOSTIC_MODE = "true";
  const headers = {"x-alice-heli-diagnostic":"1","x-alice-heli-extended":"1"};
  assert.equal(getRuntimeBudget({}, {}).totalMs, 3600);
  assert.equal(getRuntimeBudget({}, {}).searchMs, 850);
  assert.equal(getRuntimeBudget({}, {}).modelMs, 3300);
  assert.equal(getRuntimeBudget({headers}, {session:{}}).modelMs, 2700);
  assert.equal(getRuntimeBudget({headers}, {meta:{}}).modelMs, 2700);
  assert.equal(getRuntimeBudget({headers}, {}).totalMs, 9000);
  process.env.VERCEL_ENV = "production";
  assert.equal(getRuntimeBudget({headers}, {}).totalMs, 3600);
});

test("same-origin test page is Preview-only and load does not invoke Heli", async t => {
  const previousEnv = process.env.VERCEL_ENV;
  t.after(() => { if (previousEnv == null) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = previousEnv; });
  t.mock.method(globalThis, "fetch", () => { throw new Error("must not call Heli"); });
  let payload, contentType;
  const res = {status(){return this;}, json(x){payload=x;return x;}, send(x){payload=x;return x;}, setHeader(k,v){if(k==="Content-Type")contentType=v;}};
  process.env.VERCEL_ENV = "preview";
  await handler({method:"GET",query:{heliTest:"1"}}, res);
  assert.match(payload, /Nemotron Preview/);
  assert.equal(contentType, "text/html; charset=utf-8");
  process.env.VERCEL_ENV = "production";
  await handler({method:"GET",query:{heliTest:"1"}}, res);
  assert.equal(payload.ok, true);
});

test("Alice POST with session never exposes probe diagnostics", async t => {
  await mockHeli(t, {choices:[{finish_reason:"stop",message:{content:{text:"Ответ"}}}]});
  const previousEnv = process.env.VERCEL_ENV;
  t.after(() => { if (previousEnv == null) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = previousEnv; });
  process.env.VERCEL_ENV = "preview";
  let payload;
  const res = {status(){return this;},json(x){payload=x;return x;}};
  await handler({method:"POST",headers:{"x-alice-heli-diagnostic":"1"},body:{session:{},request:{command:"Вопрос"}}},res);
  assert.equal(payload.response.text,"Ответ");
  assert.equal("diagnostics" in payload,false);
  await handler({method:"POST",headers:{"x-alice-heli-diagnostic":"1"},body:{request:{command:"Вопрос"}}},res);
  assert.equal(payload.diagnostics.finish_reason,"stop");
  assert.equal(payload.diagnostics.extended,false);
});

test("model deadline aborts a slow upstream", async t => {
  await mockHeli(t, {});
  t.mock.method(globalThis, "fetch", async (_url, options) =>
    new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {once:true})));
  await assert.rejects(askHeli("Вопрос", [], "", 250), e => e.message === "UPSTREAM_TIMEOUT" && e.timeoutMs === 250);
});
