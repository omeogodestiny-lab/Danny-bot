# Danny Bot

WhatsApp bot + dark dashboard + KnightBot-compatible API gateway.

## Included
- WhatsApp QR pairing and phone-number pairing
- \`.menu\`, \`.help\`, and \`.ping\` commands
- Mobile-friendly dashboard at \`/dashboard/\`
- Dashboard protected by HTTP Basic Authentication
- \`/health\` Railway health endpoint
- GET \`/api/*\` gateway to KnightBot; upstream API key stays server-side

## Deploy to Railway
1. Deploy this repository: \`omeogodestiny-lab/Danny-bot\`.
2. Add a Railway Volume mounted at \`/app/data\`.
3. Add these Railway variables:

| Variable | Value |
|---|---|
| \`BOT_NAME\` | \`Danny Bot\` |
| \`BOT_PREFIX\` | \`.\` |
| \`DASHBOARD_USER\` | \`admin\` |
| \`DASHBOARD_PASSWORD\` | Choose a strong private password |
| \`AUTH_DIR\` | \`/app/data/auth\` |
| \`KNIGHTBOT_BASE_URL\` | \`https://knightbotapi.stream\` |
| \`KNIGHTBOT_API_KEY\` | Your valid KnightBot key, if required |

4. Deploy and open your Railway public domain. The dashboard is at \`/dashboard/\`.
5. Sign in, then pair WhatsApp using QR or phone-number pairing.

## API examples
- \`/api/ai/chat?q=hello\`
- \`/api/download?url=ENCODED_URL&type=mp3\`

The gateway forwards GET requests and injects \`KNIGHTBOT_API_KEY\` server-side. Only upstream routes that are documented and enabled will work. Never put API keys in GitHub or browser code.

## Persistence and security
- The Railway Volume mounted at \`/app/data\` stores WhatsApp credentials; without it, redeploys may require pairing again.
- Set a strong dashboard password before opening the dashboard publicly.
- Never commit \`.env\` or share your password/API key.
- This is a starter with basic WhatsApp commands and documented API passthrough, not an independent reimplementation of every KnightBot endpoint.
- Respect platform terms and copyright rules. Railway availability and billing depend on your plan.
