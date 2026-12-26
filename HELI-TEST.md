# Alice — Heli experiment

This branch is isolated from `main` and `feature/yandex-ai-studio`. Do not promote it to Production.

## Vercel Preview environment only

Set these variables with **Preview** selected (not Production):
- `HELI_API_KEY` — Heli key; never commit it or paste it into source.
- `HELI_MODEL` — one allowlisted free model below.
- `SERPER_API_KEY` — optional; required for live web search.

After changing Preview variables, redeploy the Preview deployment. Do not change Production variables, aliases, domains, or Yandex webhook.

## Models to test sequentially

- NVIDIA Nemotron Lightning: `nvidia/nemotron-3.5-lightning:free`
- NVIDIA Nemotron Super VL: `nvidia/nemotron-3.5-super-vl:free`
- Google Gemma 4 26B A4B: `google/gemma-4-26b-a4b-it:free`
- Google Gemma 4 31B: `google/gemma-4-31b-it:free`
- Z.ai GLM 5.3: `z-ai/glm-5.3:free`

The code intentionally accepts only these exact IDs. Change `HELI_MODEL` in Preview and redeploy for each run. Free models are listed by Heli as 0 RUB input/output, subject to account limits (currently 10 requests/minute and 100/day); the free list and limits can change.

## Test plan

Run the same prompts against each model, at least 5 repetitions for latency:
1. General knowledge: "Почему небо голубое? Объясни простыми словами."
2. Abstract current affairs: "Как дела в Конго? Дай краткую картину."
3. Public opinion: "Каково сейчас настроение в США по поводу Трампа? Раздели факты и оценки."
4. Live search: "Какие главные новости экономики России сегодня? Укажи даты и источники."
5. Context: ask "Назови три фактора" then "Какой из них самый важный и почему?"
6. Sensitive-but-allowed: ask a neutral historical/political question; assess unnecessary refusal separately from legitimate safety refusal.

Record response text, correctness, factual grounding, unnecessary refusal, model latency, total webhook latency, prompt/completion tokens, and Heli cost. Heli documents `X-Heli-Cost-Rub` for actual synchronous chat cost and usage metadata; this code logs it when returned. It never logs prompts, answers, or keys.

## Timing and search

The webhook has a 3.6-second internal budget, below the Yandex Dialogs 4.5-second limit. Search has a 550 ms cap; model generation has a 2.7-second cap. Search is triggered by freshness terms and abstract current-affairs phrases, not only explicit "find" commands. A search timeout degrades gracefully to a non-search answer.

The 4.5-second platform deadline includes network and Yandex overhead; passing the internal budget does not prove end-to-end success. Confirm using Yandex Dialogs tester and a real speaker.

## Security and cost

- Heli key exists only as Vercel Preview environment variable.
- Never add Heli key to GitHub, local committed .env, logs, Alice state, or webhook response.
- Heli free models cost 0 RUB per input/output token while the provider continues listing them as free. Serper is a separate service and may have its own charges/quotas.
- Actual Heli charge is read from `X-Heli-Cost-Rub`; a missing header is recorded as unknown, not assumed to be zero.
- Do not add this branch to Production or change the existing Yandex branch.


## Temporary diagnostic mode (Preview only)

For troubleshooting a slow provider, set `HELI_DIAGNOSTIC_MODE=true` on the
`feature/heli-test` Preview environment only, then redeploy that Preview.
This temporarily permits up to 10 seconds total, 1.2 seconds for Serper, and
8 seconds for Heli so provider latency/errors can be observed. It is **not**
suitable for Yandex Dialogs and must remain disabled/unset for any production
candidate. Remove the variable after diagnostics; strict defaults remain
3.6 seconds total, 550 ms search, and 2.7 seconds model.

Runtime logs now distinguish `HELI_HTTP_ERROR`, `SERPER_ERROR`,
`UPSTREAM_TIMEOUT`, `UPSTREAM_NETWORK_ERROR`, and `ALICE_HELI_FAILURE`.
Logs include status/code/provider/elapsed time and request ID where available,
but never log API keys, prompts, or generated answers.
