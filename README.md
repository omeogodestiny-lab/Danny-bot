# Danny Bot

WhatsApp bot + dark dashboard + KnightBot-compatible API gateway.

## What is included
- WhatsApp connection using Baileys
- QR-code and phone-number pairing in the dashboard
- `.menu`, `.help`, and `.ping` commands
- `/health` endpoint for Railway
- `/api/*` GET passthrough to `KNIGHTBOT_BASE_URL`
- API key injected server-side; never expose it in browser code

## Deploy to Railway
1. Upload this project to the **Danny-bot** GitHub repository (not the separate `Danny` repository).
2. In Railway, create a new project and deploy from the `Danny-bot` GitHub repository.
3. Add a Railway Volume mounted at `/app/data`.
4. Add these variables in Railway:
   - `BOT_NAME` = `Danny Bot`
   - `BOT_PREFIX` = `.`
   - `DASHBOARD_USER` = `admin`
   - `DASHBOARD_PASSWORD` = a strong password you choose
   - `AUTH_DIR` = `/app/data/auth`
   - `KNIGHTBOT_BASE_URL` = `https://knightbotapi.stream`
   - `KNIGHTBOT_API_KEY` = your valid KnightBot API key, if required
5. Deploy. Open the Railway public domain. The dashboard is at `/dashboard/`.
6. The browser asks for the dashboard username/password. Sign in, then pair WhatsApp.

## API examples
- `https://YOUR-DOMAIN/api/ai/chat?q=hello`
- `https://YOUR-DOMAIN/api/download?url=ENCODED_URL&type=mp3`

The gateway forwards the path and query to KnightBot and adds the configured key. The KnightBot documentation supplied so far only documents some route families; undocumented routes are not guaranteed to work.

## Important
- Do not commit `.env` or paste your API key into GitHub.
- The Railway Volume is essential: it stores the WhatsApp login session across redeploys.
- This is a starter deployment, not a fully featured clone of every KnightBot function. It currently implements the documented API passthrough and basic WhatsApp commands.
- Use only media and services you have permission to access. Respect each platform's terms and copyright rules.
- Railway usage, sleep, and billing depend on your Railway plan.
