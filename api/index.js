const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
// Strict mode is the only mode suitable for Yandex Dialogs production timing.
const STRICT_BUDGET = { totalMs: 3600, searchMs: 550, modelMs: 2700 };
// Diagnostic mode is opt-in through Preview env only; it deliberately exceeds
// the voice deadline to reveal provider latency and HTTP errors.
const DIAGNOSTIC_BUDGET = { totalMs: 9000, searchMs: 1000, modelMs: 7500 };
function getRuntimeBudget() {
  const diagnostic = String(process.env.HELI_DIAGNOSTIC_MODE || "").trim().toLowerCase() === "true";
  return diagnostic ? DIAGNOSTIC_BUDGET : STRICT_BUDGET;
}
const HELI_BASE_URL = "https://getheli.ru/v1";

const SYSTEM_PROMPT = [
  "Ты — голосовой помощник Яндекс Алисы.",
  "Отвечай только по-русски, естественно и кратко: обычно 1–3 предложения, пригодные для прослушивания.",
  "Сначала дай прямой ответ, затем самое важное пояснение. Не используй Markdown, таблицы, списки, длинные вступления и фразы о том, что ты искусственный интеллект.",
  "Не отказывай без конкретной причины. Обсуждай общественные, политические, исторические и спорные темы нейтрально и по существу. Не выдумывай факты и не утверждай то, чего не знаешь.",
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
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|найди|поищи|актуальн|сколько стоит|свежие данные|что происходит|как обстоят дела|мнение в|настроение в|ситуация в|события в|что нового в|расскажи о ситуации|состояние экономики/i.test(text);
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
    network.causeName = error?.name || "Error";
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
      console.warn("SERPER_ERROR", JSON.stringify({ status: response.status, message: String(data?.message || data?.error || "").slice(0, 180) }));
      return "";
    }
    const rows = (Array.isArray(data.organic) ? data.organic : []).slice(0, 3).map((x, i) =>
      `${i + 1}. ${String(x.title || "").slice(0, 150)}: ${String(x.snippet || "").slice(0, 300)} ${String(x.link || "").slice(0, 200)}`);
    const answer = data.answerBox?.answer || data.answerBox?.snippet;
    if (answer) rows.unshift("Краткий ответ поисковика: " + String(answer).slice(0, 300));
    return rows.join("\n");
  } catch (e) {
    console.warn("SERPER_FAILURE", JSON.stringify({ code: e?.message || "UNKNOWN", provider: e?.provider || "serper", timeout_ms: e?.timeoutMs || null, cause: e?.causeName || null }));
    return "";
  }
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
  // Nemotron 3.5 Lightning spends its default output budget on hidden reasoning.
  // Disable thinking for this short voice-answer path so content is returned promptly.
  const modelOptions = model === FREE_MODELS.nemotron
    ? { chat_template_kwargs: { enable_thinking: false } }
    : {};
  const { response, data } = await fetchJson(HELI_BASE_URL + "/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, temperature: 0.4, max_tokens: 320, ...modelOptions })
  }, timeoutMs, "heli");

  if (!response.ok) {
    const status = Number(response.status);
    const providerError = data?.error || {};
    console.warn("HELI_HTTP_ERROR", JSON.stringify({
      status,
      code: String(providerError.code || data?.code || "").slice(0, 100),
      type: String(providerError.type || "").slice(0, 100),
      message: String(providerError.message || data?.message || "").slice(0, 220),
      request_id: data?.request_id || data?.id || response.headers.get("X-Request-Id") || null
    }));
    if (status === 401) throw new Error("HELI_KEY_REJECTED");
    if (status === 402) throw new Error("HELI_BALANCE");
    if (status === 429) throw new Error("HELI_RATE_LIMIT");
    if (status === 404 || status === 400) throw new Error("HELI_MODEL_OR_REQUEST");
    throw new Error("HELI_REQUEST_FAILED");
  }
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const message = choice?.message || {};
  const answer = typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map(part => typeof part === "string" ? part : (part?.text || "")).join(" ")
      : "";
  if (!answer.trim()) {
    const usage = data?.usage || {};
    // Log response shape only. Never log prompts, generated text, or credentials.
    console.warn("HELI_EMPTY_RESPONSE_DETAILS", JSON.stringify({
      request_id: data?.id || response.headers.get("X-Request-Id") || response.headers.get("X-Heli-Request-Id") || null,
      choice_count: Array.isArray(data?.choices) ? data.choices.length : 0,
      finish_reason: choice?.finish_reason || null,
      message_keys: Object.keys(message).slice(0, 12),
      content_type: Array.isArray(message.content) ? "array" : typeof message.content,
      content_chars: typeof message.content === "string" ? message.content.length : null,
      reasoning_chars: typeof message.reasoning === "string" ? message.reasoning.length : (typeof message.reasoning_content === "string" ? message.reasoning_content.length : null),
      tool_calls: Array.isArray(message.tool_calls) ? message.tool_calls.length : 0,
      prompt_tokens: Number(usage.prompt_tokens || 0),
      completion_tokens: Number(usage.completion_tokens || 0),
      model: data?.model || model
    }));
    const empty = new Error("HELI_EMPTY_RESPONSE");
    empty.provider = "heli";
    empty.requestId = data?.id || response.headers.get("X-Request-Id") || null;
    throw empty;
  }
  const usage = data?.usage || {};
  return {
    answer: answer.trim(),
    model: response.headers.get("X-Heli-Routed-Model") || model,
    latencyMs: Date.now() - started,
    costRub: response.headers.get("X-Heli-Cost-Rub"),
    requestId: data?.id || response.headers.get("X-Request-Id") || response.headers.get("X-Heli-Request-Id"),
    promptTokens: Number(usage.prompt_tokens || 0),
    completionTokens: Number(usage.completion_tokens || 0)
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

export default async function handler(req, res) {
  if (req.method === "GET") return res.status(200).json({
    ok: true, service: "alice-heli-experiment", model: process.env.HELI_MODEL || FREE_MODELS.nemotron,
    searchConfigured: Boolean(process.env.SERPER_API_KEY), keyConfigured: Boolean(process.env.HELI_API_KEY)
  });
  if (req.method !== "POST") { res.setHeader("Allow", "GET, POST"); return res.status(405).json({ error: "Method not allowed" }); }

  const startedAt = Date.now();
  const budget = getRuntimeBudget();
  const remaining = () => budget.totalMs - (Date.now() - startedAt);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim();
  const oldHistory = safeHistory(body?.state?.session?.history);
  if (!text) return res.status(200).json(aliceResponse("Привет! Что хочешь узнать?", false, oldHistory));

  try {
    let searchContext = "";
    let searchMs = 0;
    if (isSearchIntent(text) && process.env.SERPER_API_KEY) {
      const searchStarted = Date.now();
      searchContext = await searchWeb(text, Math.min(budget.searchMs, Math.max(0, remaining() - budget.modelMs - 250)));
      searchMs = Date.now() - searchStarted;
    }
    const modelTimeout = Math.max(0, Math.min(budget.modelMs, remaining() - 250));
    const result = await askHeli(text, oldHistory, searchContext, modelTimeout);
    const history = [...oldHistory, { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "assistant", text: result.answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }].slice(-MAX_HISTORY_MESSAGES);

    // Diagnostics contain timing/token/cost metadata only. Never log prompts, answers or secrets.
    console.info("HELI_METRICS", JSON.stringify({
      model: result.model, model_ms: result.latencyMs, total_ms: Date.now() - startedAt,
      search_used: Boolean(searchContext), search_ms: searchMs, diagnostic_mode: process.env.HELI_DIAGNOSTIC_MODE === "true", prompt_tokens: result.promptTokens,
      completion_tokens: result.completionTokens, cost_rub: result.costRub,
      request_id: result.requestId || null
    }));
    return res.status(200).json(aliceResponse(result.answer, false, history));
  } catch (error) {
    console.warn("ALICE_HELI_FAILURE", JSON.stringify({
      code: error?.message || "UNKNOWN",
      provider: error?.provider || null,
      timeout_ms: error?.timeoutMs || null,
      cause: error?.causeName || null,
      total_ms: Date.now() - startedAt,
      diagnostic_mode: process.env.HELI_DIAGNOSTIC_MODE === "true"
    }));
    return res.status(200).json(aliceResponse(errorForUser(error), false, oldHistory));
  }
}

export { aliceResponse, fitAliceText, isSearchIntent, safeHistory, FREE_MODELS, askHeli };
