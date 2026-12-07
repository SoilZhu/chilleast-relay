# Repository Guidelines for AI Agents

- **Worker Identity**: Keep `"name": "chilleast-ai-relay"` in `wrangler.jsonc` unchanged so deployments continue updating the existing Cloudflare Worker and custom domain bindings (`chilleast-llm-api.soilzhu.su`, `ics.chilleast.soilzhu.su`).
- **No Secrets in Repo**: Never commit `.dev.vars` or real API keys. Secrets (`WORKER_API_KEY`, `UPSTREAM_API_KEY`) must only be set via `wrangler secret put` or local `.dev.vars`.
- **Mandatory Checks**: Before finishing any code change, run `npm run check` (`tsc --noEmit` + `biome check .` + `vitest run`) and `npm run deploy:dry`.
- **Code Style**: Follow `biome.json` (2 spaces, single quotes, trailing commas) and TypeScript `strict: true` + `noUncheckedIndexedAccess: true`.
