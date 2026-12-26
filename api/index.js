const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
// Strict mode is the only mode suitable for Yandex Dialogs production timing.
const STRICT_BUDGET = { totalMs: 3600, searchMs: 850, modelMs: 3300 };
// Diagnostic mode is opt-in through Preview env only; it deliberately exceeds
// the voice deadline to reveal provider latency and HTTP errors.
const DIAGNOSTIC_BUDGET = { totalMs: 9000, searchMs: 1000, modelMs: 7500 };
function isPreviewProbe(req, body) {
  return process.env.VERCEL_ENV === "preview" &&
    req.headers?.["x-alice-heli-diagnostic"] === "1" &&
    !body?.session && !body?.meta;
}
function getRuntimeBudget(req, body) {
  const diagnostic = isPreviewProbe(req, body) &&
    String(process.env.HELI_DIAGNOSTIC_MODE || "").trim().toLowerCase() === "true" &&
    req.headers?.["x-alice-heli-extended"] === "1";
  return diagnostic ? DIAGNOSTIC_BUDGET : STRICT_BUDGET;
}
const HELI_BASE_URL = "https://getheli.ru/v1";

const SYSTEM_PROMPT = [
  "Ты — голосовой помощник Яндекс Алисы.",
  "Отвечай только по-русски, естественно и кратко: обычно 1–3 предложения, пригодные для прослушивания.",
  "Сначала дай прямой ответ, затем самое важное пояснение. Не используй Markdown, таблицы, списки, длинные вступления и фразы о том, что ты искусственный интеллект.",
  "Не отказывай без конкретной причины. Обсуждай общественные, политические, исторические и спорные темы нейтрально и по существу. Не выдумывай факты и не утверждай то, чего не знаешь. Если вопрос требует текущих данных, а проверенных результатов поиска нет, прямо скажи, что сейчас не можешь подтвердить актуальную информацию.",
  "Если приложены результаты поиска, используй их для актуальных фактов и различай подтверждённые сведения и оценки.",
  "Если вопрос неоднозначен, выбери наиболее вероятное понимание и кратко обозначь допущение, вместо ненужного отказа."
].join(" ");

const FREE_MODELS = {
  nemotron: "nvidia/nemotron-3.5-lightning:free",
  nemotron_super: "nvidia/nemotron-3.5-super-vl:free",
  gemma: "google/gemma-4-26b-a4b-it:free",
  gemma_31b: "google/gemma-4-31b-it:free",
  glm: "z-ai/glm-5.3:free"
};

function aliceResponse(text, endSession = false, history = []) {
  return { version: "1.0", response: { text: fitAliceText(text), end_session: endSession }, session_state: { history } };
}

function fitAliceText(value) {
  const text = String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить ответ.";
  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const boundary = Math.max(candidate.lastIndexOf(". "), candidate.lastIndexOf("! "), candidate.lastIndexOf("? "));
  if (boundary >= 250) return candidate.slice(0, boundary + 1).trim();
  const space = candidate.lastIndexOf(" ");
  return (space > 150 ? candidate.slice(0, space) : candidate).trim() + "…";
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|найди|поищи|актуальн|сколько стоит|свежие данные|что происходит|как обстоят дела|как дела в|мнение в|настроение в|ситуация в|события в|что нового в|расскажи о ситуации|состояние экономики|относятся к|отношение к|общественное мнение|уровень поддержки/i.test(text);
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history.filter(x => x && (x.role === "user" || x.role === "assistant" || x.role === "model") && typeof x.text === "string")
    .slice(-MAX_HISTORY_MESSAGES).map(x => ({ role: x.role === "model" ? "assistant" : x.role, text: x.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }));
}

async function fetchJson(url, options, timeoutMs, provider) {
  const controller = new AbortController();
  const effectiveTimeout = Math.max(100, timeoutMs);
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } catch (error) {
    if (error?.name === "AbortError" || error?.message === "This operation was aborted") {
      const timeout = new Error("UPSTREAM_TIMEOUT");
      timeout.provider = provider;
      timeout.timeoutMs = effectiveTimeout;
      throw timeout;
    }
    const network = new Error("UPSTREAM_NETWORK_ERROR");
    network.provider = provider;
    network.causeName = ["TypeError", "Error", "AbortError", "SyntaxError"].includes(error?.name) ? error.name : "Error";
    throw network;
  } finally { clearTimeout(timer); }
}

async function searchWeb(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY;
  if (!key || timeoutMs < 150) return "";
  try {
    const { response, data } = await fetchJson("https://google.serper.dev/search", {
      method: "POST",
      headers: { "X-API-KEY": key, "Content-Type": "application/json" },
      body: JSON.stringify({ q: query, gl: "ru", hl: "ru", num: 3 })
    }, timeoutMs, "serper");
    if (!response.ok) {
      console.warn("SERPER_ERROR", JSON.stringify({ status: response.status }));
      return "";
    }
    const rows = (Array.isArray(data.organic) ? data.organic : []).slice(0, 3).map((x, i) =>
      `${i + 1}. ${String(x.title || "").slice(0, 150)}: ${String(x.snippet || "").slice(0, 300)} ${String(x.link || "").slice(0, 200)}`);
    const answer = data.answerBox?.answer || data.answerBox?.snippet;
    if (answer) rows.unshift("Краткий ответ поисковика: " + String(answer).slice(0, 300));
    return rows.join("\n");
  } catch (e) {
    console.warn("SERPER_FAILURE", JSON.stringify({ code: safeErrorCode(e), provider: e?.provider || "serper", timeout_ms: e?.timeoutMs || null, cause: e?.causeName || null }));
    return "";
  }
}

// Parse only visible content fields. Never fall back to hidden reasoning or refusals.
function extractContent(value, depth = 0, textNode = false) {
  if (depth > 12 || value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(part => extractContent(part, depth + 1, textNode)).filter(x => x.trim()).join(" ");
  if (typeof value !== "object") return "";
  if (typeof value.type === "string" && !["text", "output_text", "content", "message"].includes(value.type)) return "";
  for (const field of ["text", "output_text", "content", "parts", ...(textNode || value.type == null || value.type === "text" || value.type === "output_text" ? ["value"] : [])]) {
    if (!Object.hasOwn(value, field)) continue;
    const text = extractContent(value[field], depth + 1, field === "text" || field === "output_text");
    if (text.trim()) return text;
  }
  return "";
}
const STRUCTURAL_KEYS = new Set(["id", "object", "model", "created", "choices", "usage", "index", "message", "finish_reason", "role", "content", "text", "value", "type", "parts", "output_text", "refusal", "reasoning", "reasoning_content", "reasoning_details", "tool_calls", "function_call", "annotations", "prompt_tokens", "completion_tokens", "total_tokens", "completion_tokens_details", "prompt_tokens_details", "reasoning_tokens", "cached_tokens", "code", "param", "error"]);
const FINISH_REASONS = new Set(["stop", "length", "tool_calls", "function_call", "content_filter", "error", "cancelled"]);
const ERROR_CODES = new Set(["MISSING_HELI_KEY", "HELI_KEY_REJECTED", "HELI_BALANCE", "HELI_RATE_LIMIT", "HELI_MODEL_OR_REQUEST", "HELI_REQUEST_FAILED", "HELI_EMPTY_RESPONSE", "MODEL_NOT_ALLOWED", "TIME_BUDGET_EXHAUSTED", "UPSTREAM_TIMEOUT", "UPSTREAM_NETWORK_ERROR"]);
function safeErrorCode(error) { return ERROR_CODES.has(error?.message) ? error.message : "UNKNOWN"; }
function fieldType(value) { return value === null ? "null" : Array.isArray(value) ? "array" : typeof value; }
function knownKeys(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { keys: [], unknown_key_count: 0 };
  const keys = Object.keys(value);
  return { keys: keys.filter(key => STRUCTURAL_KEYS.has(key)), unknown_key_count: keys.filter(key => !STRUCTURAL_KEYS.has(key)).length };
}
function safeToken(value) { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null; }
function safeCost(value) { return typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? value : null; }
function responseDiagnostics(data, message, choice, answer, requestOptions, latencyMs) {
  const usage = data?.usage || {};
  const reasoning = typeof message.reasoning === "string" ? message.reasoning : message.reasoning_content;
  const content = message.content;
  const messageShape = knownKeys(message);
  const contentShape = knownKeys(content);
  return {
    model: requestOptions.model,
    http_status: 200,
    requested_max_tokens: requestOptions.max_tokens,
    requested_reasoning_effort: requestOptions.reasoning?.effort ?? null,
    choice_count: Array.isArray(data?.choices) ? data.choices.length : 0,
    finish_reason: FINISH_REASONS.has(choice?.finish_reason) ? choice.finish_reason : null,
    response_keys: knownKeys(data).keys,
    response_unknown_key_count: knownKeys(data).unknown_key_count,
    message_keys: messageShape.keys,
    message_unknown_key_count: messageShape.unknown_key_count,
    message_field_types: Object.fromEntries(messageShape.keys.map(key => [key, fieldType(message[key])])),
    content_type: fieldType(content),
    content_keys: contentShape.keys,
    content_unknown_key_count: contentShape.unknown_key_count,
    content_part_types: Array.isArray(content) ? content.slice(0, 12).map(fieldType) : [],
    content_chars: content == null ? null : answer.length,
    reasoning_chars: typeof reasoning === "string" ? reasoning.length : null,
    reasoning_type: fieldType(message.reasoning ?? message.reasoning_content),
    tool_calls: Array.isArray(message.tool_calls) ? message.tool_calls.length : 0,
    usage_keys: knownKeys(usage).keys,
    usage_unknown_key_count: knownKeys(usage).unknown_key_count,
    usage: {
      prompt_tokens: safeToken(usage.prompt_tokens),
      completion_tokens: safeToken(usage.completion_tokens),
      total_tokens: safeToken(usage.total_tokens),
      reasoning_tokens: safeToken(usage.completion_tokens_details?.reasoning_tokens)
    },
    model_ms: latencyMs
  };
}

async function askHeli(text, history, searchContext, timeoutMs) {
  const key = process.env.HELI_API_KEY;
  if (!key) throw new Error("MISSING_HELI_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");
  const model = String(process.env.HELI_MODEL || FREE_MODELS.nemotron).trim();
  if (!Object.values(FREE_MODELS).includes(model)) throw new Error("MODEL_NOT_ALLOWED");

  const prompt = searchContext
    ? `${text}\n\nАктуальные результаты поиска:\n${searchContext}\nИспользуй их только если они относятся к вопросу.`
    : text;
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...safeHistory(history).map(x => ({ role: x.role, content: x.text })),
    { role: "user", content: prompt }
  ];
  const started = Date.now();
  // Heli's documentation describes reasoning.effort, but "none" must be
  // verified against this model's actual response; do not assume it disables thinking.
  const modelOptions = model === FREE_MODELS.nemotron
    ? { max_tokens: 256, reasoning: { effort: "none" } }
    : { max_tokens: 256 };
  const requestOptions = { model, messages, temperature: 0.4, ...modelOptions };
  const { response, data } = await fetchJson(HELI_BASE_URL + "/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(requestOptions)
  }, timeoutMs, "heli");

  if (!response.ok) {
    const status = Number(response.status);
    // Provider error messages and arbitrary identifiers can echo secrets or prompt data.
    console.warn("HELI_HTTP_ERROR", JSON.stringify({
      status, model, requested_max_tokens: requestOptions.max_tokens,
      requested_reasoning_effort: requestOptions.reasoning?.effort ?? null,
      error_type: fieldType(data?.error), error_keys: knownKeys(data?.error).keys,
      model_ms: Date.now() - started
    }));
    const code = ({401: "HELI_KEY_REJECTED", 402: "HELI_BALANCE", 429: "HELI_RATE_LIMIT", 404: "HELI_MODEL_OR_REQUEST", 400: "HELI_MODEL_OR_REQUEST"})[status] || "HELI_REQUEST_FAILED";
    const error = new Error(code);
    error.provider = "heli";
    error.diagnostics = { http_status: status, model, requested_max_tokens: requestOptions.max_tokens, requested_reasoning_effort: requestOptions.reasoning?.effort ?? null, model_ms: Date.now() - started };
    throw error;
  }
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const message = choice?.message && typeof choice.message === "object" ? choice.message : {};
  const answer = extractContent(message.content).trim();
  const latencyMs = Date.now() - started;
  const diagnostics = responseDiagnostics(data, message, choice, answer, requestOptions, latencyMs);
  console.info("HELI_RESPONSE_DETAILS", JSON.stringify(diagnostics));
  if (!answer) {
    const empty = new Error("HELI_EMPTY_RESPONSE");
    empty.provider = "heli";
    empty.diagnostics = diagnostics;
    throw empty;
  }
  return {
    answer, model, latencyMs,
    costRub: safeCost(response.headers.get("X-Heli-Cost-Rub")),
    promptTokens: diagnostics.usage.prompt_tokens,
    completionTokens: diagnostics.usage.completion_tokens,
    diagnostics
  };
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_HELI_KEY": return "Сервер не настроен: добавьте HELI_API_KEY в переменные Vercel Preview.";
    case "HELI_KEY_REJECTED": return "Heli не принял API-ключ. Проверьте его в настройках Preview.";
    case "HELI_BALANCE": return "Heli сообщил, что для этой модели недостаточно баланса. Проверьте, что выбрана бесплатная модель.";
    case "HELI_RATE_LIMIT": return "Сервис временно ограничил частоту запросов. Попробуйте через минуту.";
    case "HELI_MODEL_OR_REQUEST": return "Выбранная модель сейчас недоступна или не приняла запрос. Проверьте её ID в каталоге Heli.";
    case "HELI_EMPTY_RESPONSE": return "Модель вернула пустой ответ. Попробуйте переформулировать вопрос.";
    case "MODEL_NOT_ALLOWED": return "Модель не входит в разрешённый список эксперимента.";
    case "TIME_BUDGET_EXHAUSTED":
    case "UPSTREAM_TIMEOUT": return "Сервис не успел ответить за отведённое время. Попробуйте ещё раз.";
    case "UPSTREAM_NETWORK_ERROR": return "Не удалось установить соединение с сервисом модели. Попробуйте ещё раз.";
    default: return "Не получилось получить ответ от модели. Попробуйте ещё раз чуть позже.";
  }
}

// A manual, fixed-prompt probe for Preview only. Loading this page does not call Heli.
const PREVIEW_TEST_HTML = `<!doctype html><html lang="ru"><meta charset="utf-8"><title>Nemotron Preview</title>
<h1>Nemotron Preview</h1><p>Один бесплатный запрос: сколько минут в одном часе?</p>
<button id="strict">Запуск: 3,6 с</button> <button id="extended">Расширенная диагностика</button>
<pre id="result">Готов к тесту.</pre>
<script>
async function run(extended) {
  const result = document.getElementById("result");
  const buttons = document.querySelectorAll("button");
  buttons.forEach(b => b.disabled = true);
  result.textContent = "Проверка...";
  const start = performance.now();
  try {
    const response = await fetch(location.pathname, {
      method: "POST",
      headers: {"Content-Type": "application/json", "X-Alice-Heli-Diagnostic": "1", ...(extended ? {"X-Alice-Heli-Extended": "1"} : {})},
      body: JSON.stringify({request: {command: "Сколько минут в одном часе? "}})
    });
    const data = await response.json();
    result.textContent = JSON.stringify({status: response.status, elapsed_ms: Math.round(performance.now()-start), answer: data.response?.text, diagnostics: data.diagnostics ?? null}, null, 2);
  } catch { result.textContent = "Не удалось выполнить проверку."; }
  finally { buttons.forEach(b => b.disabled = false); }
}
document.getElementById("strict").onclick = () => run(false);
document.getElementById("extended").onclick = () => run(true);
</script></html>`;

export default async function handler(req, res) {
  if (req.method === "GET" && process.env.VERCEL_ENV === "preview" && req.query?.heliTest === "1") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(200).send(PREVIEW_TEST_HTML);
  }
  if (req.method === "GET") return res.status(200).json({
    ok: true, service: "alice-heli-experiment", model: process.env.HELI_MODEL || FREE_MODELS.nemotron, vercel_region: process.env.VERCEL_REGION || null,
    searchConfigured: Boolean(process.env.SERPER_API_KEY), keyConfigured: Boolean(process.env.HELI_API_KEY)
  });
  if (req.method !== "POST") { res.setHeader("Allow", "GET, POST"); return res.status(405).json({ error: "Method not allowed" }); }

  const startedAt = Date.now();
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const budget = getRuntimeBudget(req, body);
  const probe = isPreviewProbe(req, body);
  if (probe && (process.env.HELI_MODEL || FREE_MODELS.nemotron).trim() !== FREE_MODELS.nemotron) {
    return res.status(409).json({error: "NEMOTRON_NOT_SELECTED"});
  }
  const remaining = () => budget.totalMs - (Date.now() - startedAt);
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim();
  const oldHistory = safeHistory(body?.state?.session?.history);
  if (!text) return res.status(200).json(aliceResponse("Привет! Что хочешь узнать?", false, oldHistory));

  try {
    let searchContext = "";
    let searchMs = 0;
    const needsFreshData = isSearchIntent(text);
    if (needsFreshData && process.env.SERPER_API_KEY) {
      const searchStarted = Date.now();
      searchContext = await searchWeb(text, Math.min(budget.searchMs, Math.max(0, remaining() - 2500 - 250)));
      searchMs = Date.now() - searchStarted;
    }
    // Never let the model invent current facts when live search failed or returned nothing.
    if (needsFreshData && !searchContext) {
      const message = "Не удалось проверить актуальные данные: поиск сейчас недоступен. Попробуйте повторить запрос позже.";
      return res.status(200).json({ ...aliceResponse(message, false, oldHistory), ...(probe ? { diagnostics: { error: "SEARCH_UNAVAILABLE", search_ms: searchMs, total_ms: Date.now() - startedAt, vercel_region: process.env.VERCEL_REGION || null } } : {}) });
    }
    const modelTimeout = Math.max(0, Math.min(budget.modelMs, remaining() - 250));
    const result = await askHeli(text, oldHistory, searchContext, modelTimeout);
    const history = [...oldHistory, { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "assistant", text: result.answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }].slice(-MAX_HISTORY_MESSAGES);

    // Diagnostics contain timing/token/cost metadata only. Never log prompts, answers or secrets.
    console.info("HELI_METRICS", JSON.stringify({
      model: result.model, model_ms: result.latencyMs, total_ms: Date.now() - startedAt, vercel_region: process.env.VERCEL_REGION || null,
      search_used: Boolean(searchContext), search_ms: searchMs, diagnostic_mode: budget === DIAGNOSTIC_BUDGET, prompt_tokens: result.promptTokens,
      completion_tokens: result.completionTokens, cost_rub: result.costRub
    }));
    return res.status(200).json({ ...aliceResponse(result.answer, false, history), ...(probe ? { diagnostics: { ...result.diagnostics, total_ms: Date.now() - startedAt, extended: budget === DIAGNOSTIC_BUDGET, cost_rub: result.costRub, search_used: Boolean(searchContext), search_ms: searchMs, vercel_region: process.env.VERCEL_REGION || null } } : {}) });
  } catch (error) {
    console.warn("ALICE_HELI_FAILURE", JSON.stringify({
      code: safeErrorCode(error),
      provider: error?.provider || null,
      timeout_ms: error?.timeoutMs || null,
      cause: error?.causeName || null,
      total_ms: Date.now() - startedAt,
      diagnostic_mode: budget === DIAGNOSTIC_BUDGET
    }));
    return res.status(200).json({ ...aliceResponse(errorForUser(error), false, oldHistory), ...(probe ? { diagnostics: { ...error?.diagnostics, error: safeErrorCode(error), total_ms: Date.now() - startedAt, extended: budget === DIAGNOSTIC_BUDGET } } : {}) });
  }
}

export { aliceResponse, fitAliceText, isSearchIntent, safeHistory, FREE_MODELS, askHeli, extractContent, getRuntimeBudget };
