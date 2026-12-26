# Z.ai API experiment (Preview only)

Branch: `feature/zai-test`

## Vercel Preview environment variables

- `AI_PROVIDER=zai`
- `ZAI_API_KEY` — Standard API key from Z.ai Open Platform
- `ZAI_MODEL=glm-4.7-flash` — initial free-model candidate
- `SERPER_API_KEY` — optional; existing search integration

Keep the key only in Vercel Preview Environment Variables. Do not add it to Production, GitHub, or chat.

## API

Base URL: `https://api.z.ai/api/paas/v4`
Endpoint: `/chat/completions`
Authentication: HTTP Bearer token.

Verify the exact model's current price and availability in the account before testing. Do not use paid model IDs under the zero-ruble constraint.

## Timeout

The existing webhook budget remains 3.6 seconds, with Serper limited to 600 ms and model generation to 2.5 seconds, leaving headroom under Yandex Dialogs' 4.5-second deadline.

## Not yet verified

- API reachability from Russia (chat.z.ai browser access does not prove API access).
- API key issuance and account eligibility.
- Free-model rate limits and actual latency from Vercel Preview.
- Quality and topic moderation behavior.
