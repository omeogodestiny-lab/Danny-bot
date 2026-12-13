require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const pino = require("pino");
const QRCode = require("qrcode");
const { runExtraCommand, EXTRA_COMMANDS } = require("./extra-commands");
// Baileys 7 is ESM-only. Load it dynamically while keeping this app CommonJS.
let baileysRuntime;
async function loadBaileys() {
  if (baileysRuntime) return baileysRuntime;
  const moduleNamespace = await import("@whiskeysockets/baileys");
  // Supports the previous CommonJS package shape during rolling deployments too.
  const exportsObject = moduleNamespace.default && typeof moduleNamespace.default === "object"
    ? moduleNamespace.default
    : moduleNamespace;
  const makeWASocket = typeof moduleNamespace.default === "function"
    ? moduleNamespace.default
    : exportsObject.default;
  if (typeof makeWASocket !== "function") {
    throw new Error("Baileys did not expose its default socket factory.");
  }
  baileysRuntime = {
    makeWASocket,
    useMultiFileAuthState: exportsObject.useMultiFileAuthState,
    DisconnectReason: exportsObject.DisconnectReason,
    fetchLatestWaWebVersion: exportsObject.fetchLatestWaWebVersion
  };
  return baileysRuntime;
}

// Baileys v6 can surface a rejected internal message-retry request when WhatsApp
// sends a retry for an undecryptable message. Treat only that known upstream
// bad-request as recoverable so it cannot terminate the whole bot process.
process.on("unhandledRejection", (reason) => {
  const message = reason?.message || String(reason);
  const stack = reason?.stack || "";
  if (message === "bad-request" && stack.includes("sendRetryRequest")) {
    console.warn("Ignored recoverable Baileys message-retry failure (bad-request); WhatsApp session remains connected.");
    return;
  }
  console.error("Unhandled promise rejection:", reason);
  setImmediate(() => { throw reason; });
});

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT || 3000);
const PREFIX = process.env.BOT_PREFIX || ".";
const BOT_NAME = process.env.BOT_NAME || "Danny Bot";
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, "..", "data", "auth");
const API_BASE = (process.env.KNIGHTBOT_BASE_URL || "https://knightbotapi.stream").replace(/\/+$/, "");
const API_KEY = process.env.KNIGHTBOT_API_KEY || "";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const aiChatHistory = new Map();

function nexusMenu() {
  const line = (command, description = "") =>
    "┃  ◦ " + PREFIX + command + (description ? "  — " + description : "");
  return [
    "╭━━〔 ◈ N E X U S  C O R E 〕━━╮",
    "┃",
    "┃       " + BOT_NAME.toUpperCase(),
    "┃       SYSTEM : ONLINE",
    "┃       PREFIX : " + PREFIX,
    "┃",
    "┣━━〔 GENERAL 〕━━━━━━━━━━━━",
    line("menu", "Command directory"),
    line("ping", "Connection test"),
    line("ai <text>", "AI assistant"),
    line("usage", "API usage"),
    "┃",
    "┣━━〔 GROUP ADMIN 〕━━━━━━━━━",
    line("kick @member"), line("promote @member"), line("demote @member"),
    line("mute / unmute"), line("tagall [message]"), line("hidetag [message]"),
    line("admins"), line("groupinfo"), line("online", "NEXUS member presence directory"), line("link / revoke"),
    "┃",
    "┣━━〔 MEDIA 〕━━━━━━━━━━━━━━",
    line("download <url> [mp3|mp4]"),
    line("yt <public YouTube URL>"),
    line("tt <public TikTok URL>"),
    line("ig <public Instagram URL>"),
    line("ytcard <YouTube URL>"),
    "┃",
    "┣━━〔 IMAGE LAB 〕━━━━━━━━━━",
    line("blur <url> [level]"),
    line("pixelate <url> [size]"),
    line("grayscale <url>"),
    line("circle <url> [size]"),
    line("upscale <url> [2-4]"),
    line("meme <url>|<top>|<bottom>"),
    line("ascii <url> [width]"),
    line("colors <url> [count]"),
    line("removebg <url>"),
    "┃",
    "┣━━〔 CARD FORGE 〕━━━━━━━━━",
    line("welcome <name>|<group>|<photo>|<count>|<theme>"),
    line("goodbye <name>|<group>|<photo>|<count>|<theme>"),
    line("rank <name>|<group>|<photo>|<xp>|<needed>"),
    line("quote"),
    line("wanted <photo>|<crime>|<reward>"),
    line("jail <photo>|<crime>|<sentence>|<cell>|<number>"),
    "┃",
    "┣━━〔 FREE API TOOLS 〕━━━━━",
    line("weather <city>"),
    line("translate <lang>|<text>"),
    line("anime <title>", "Search anime information"),
    line("song <title>"),
    line("lyrics <title>"),
    line("waifu", "Random SFW anime image"),
    line("github <user/repo>"),
    line("define <word>"),
    line("dictionary <word>"),
    line("joke"),
    line("fact"),
    line("trivia"),
    line("currency <amount> <from> <to>"),
    line("qr <text>"),
    line("country <name>"),
    line("pokemon <name>"),
    line("advice"),
    line("goodnight"),
    line("goodmorning"),
    line("eightball"),
    line("compliment"),
    line("reverse <text>"),
    line("url <url>"),
    line("news"),
    "┃",
    "┣━━〔 ANIME TRIVIA 〕━━━━━━━━",
    line("animequiz", "Start a random anime question"),
    line("animeanswer <A/B/C/D>", "Submit your answer"),
    line("animequiz stop", "End the quiz"),
    "┃",
    "╰━━〔 D A N N Y  N E X U S 〕━━╯",
    "       ◇ POWERED BY DANNY BOT ◇"
  ].join("\n");
}

let sock;
const groupPresence = new Map();
const presenceCache = new Map();
const presenceSubscriptions = new Set();
let connectionState = "disconnected";
let latestQR = "";
let pairingCode = "";
let lastError = "";
let starting = false;

function dashboardAuth(req, res, next) {
  const expectedUser = process.env.DASHBOARD_USER || "admin";
  const expectedPass = process.env.DASHBOARD_PASSWORD;
  if (!expectedPass) return res.status(503).send("Set DASHBOARD_PASSWORD in Railway variables first.");
  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) {
    res.set("WWW-Authenticate", 'Basic realm="Danny Bot Dashboard"');
    return res.status(401).send("Dashboard login required.");
  }
  let decoded = "";
  try { decoded = Buffer.from(header.slice(6), "base64").toString("utf8"); } catch {}
  const split = decoded.indexOf(":");
  const user = split >= 0 ? decoded.slice(0, split) : "";
  const pass = split >= 0 ? decoded.slice(split + 1) : "";
  if (user !== expectedUser || pass !== expectedPass) {
    res.set("WWW-Authenticate", 'Basic realm="Danny Bot Dashboard"');
    return res.status(401).send("Incorrect dashboard login.");
  }
  next();
}

app.get("/health", (_req, res) => res.json({
  ok: true, name: BOT_NAME, connection: connectionState, uptime: Math.floor(process.uptime())
}));

// KnightBot-compatible passthrough: preserves endpoint paths and query parameters.
// The upstream key is added server-side and is never exposed to dashboard clients.
app.get("/api/*", async (req, res) => {
  try {
    const upstreamUrl = new URL(API_BASE + req.originalUrl);
    if (API_KEY) upstreamUrl.searchParams.set("apikey", API_KEY);
    const headers = {};
    if (API_KEY) headers["X-API-Key"] = API_KEY;
    const upstream = await fetch(upstreamUrl, { method: "GET", headers, signal: AbortSignal.timeout(60000) });
    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    res.status(upstream.status);
    res.set("Content-Type", contentType);
    res.set("Cache-Control", "no-store");
    if (contentType.includes("application/json") || contentType.includes("text/")) {
      return res.send(await upstream.text());
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    return res.send(bytes);
  } catch (err) {
    console.error("API proxy error:", err.message);
    return res.status(502).json({ success: false, error: "KnightBot upstream unavailable" });
  }
});

app.use("/dashboard", dashboardAuth, express.static(path.join(__dirname, "..", "public")));
app.get("/", (_req, res) => res.redirect("/dashboard/"));

app.get("/status", dashboardAuth, (_req, res) => res.json({
  name: BOT_NAME, connection: connectionState, qr: Boolean(latestQR),
  pairingCode: Boolean(pairingCode), lastError
}));
app.get("/pairing/qr", dashboardAuth, async (_req, res) => {
  if (!latestQR) return res.status(404).json({ error: "QR not available yet. Start or reconnect the bot." });
  res.json({ qr: await QRCode.toDataURL(latestQR) });
});

app.post("/owner/command", dashboardAuth, async (req, res) => {
  const raw = String(req.body.command || "").trim();
  if (!raw) return res.status(400).json({ error: "Type a command first." });
  const commandText = raw.startsWith(PREFIX) ? raw : PREFIX + raw;
  const [name] = commandText.slice(PREFIX.length).trim().split(/\s+/);
  const cmd = (name || "").toLowerCase();

  if (cmd === "ping") {
    return res.json({ ok: true, command: commandText, reply: "Pong! 🏓 Danny Bot is online." });
  }
  if (cmd === "menu" || cmd === "help") {
    return res.json({ ok: true, command: commandText, reply: nexusMenu() });
  }
  return res.status(400).json({ error: `Unknown command. Try ${PREFIX}ping or ${PREFIX}menu.` });
});

app.post("/pairing/phone", dashboardAuth, async (req, res) => {
  const phone = String(req.body.phone || "").replace(/\D/g, "");
  if (!phone || phone.length < 8) return res.status(400).json({ error: "Enter the phone number with country code, digits only." });
  try {
    if (!sock || !sock.requestPairingCode) return res.status(409).json({ error: "WhatsApp socket is not ready. Wait a few seconds and retry." });
    const code = await sock.requestPairingCode(phone);
    pairingCode = code;
    res.json({ code });
  } catch (err) {
    res.status(500).json({ error: err.message || "Could not generate pairing code." });
  }
});

async function startWhatsApp() {
  if (starting) return;
  starting = true;
  try {
    const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion } = await loadBaileys();
    console.log("Starting WhatsApp client; auth directory: " + AUTH_DIR);
    const resetMarker = path.join(path.dirname(AUTH_DIR), ".whatsapp-session-reset-done");
    if (process.env.RESET_WHATSAPP_SESSION === "true" && !fs.existsSync(resetMarker)) {
      console.warn("RESET_WHATSAPP_SESSION enabled: removing the old WhatsApp pairing as requested.");
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(resetMarker), { recursive: true });
      fs.writeFileSync(resetMarker, new Date().toISOString());
      console.warn("Old WhatsApp pairing cleared once. A fresh QR/pairing code will be generated.");
    }
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    console.log("WhatsApp auth state loaded; resolving live WhatsApp Web version.");
    const waVersion = await fetchLatestWaWebVersion({
      timeout: 15000,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        "Sec-Fetch-Dest": "script",
        "Sec-Fetch-Mode": "no-cors",
        "Sec-Fetch-Site": "same-origin"
      }
    });
    if (!waVersion.isLatest) {
      throw new Error("Could not retrieve the live WhatsApp Web version: " + (waVersion.error?.message || "unknown fetch error"));
    }
    console.log("Using live WhatsApp Web version: " + waVersion.version.join("."));
    sock = makeWASocket({
      version: waVersion.version,
      auth: state,
      logger: pino({ level: "silent" }),
      browser: [BOT_NAME, "Chrome", "1.0.0"],
      printQRInTerminal: false,
      markOnlineOnConnect: false
    });

    sock.ev.on("creds.update", saveCreds);
    const normalizePresenceJid = (value) => String(value || "").replace(/:\d+@/, "@").toLowerCase();
    sock.ev.on("presence.update", ({ id, presences }) => {
      if (!presences) return;
      const entries = Object.entries(presences);
      console.log("WhatsApp presence update received:", JSON.stringify({
        participantCount: entries.length,
        states: entries.map(([, presence]) => presence?.lastKnownPresence || "unknown")
      }));
      for (const [participant, presence] of entries) {
        const state = presence?.lastKnownPresence || "unavailable";
        const key = normalizePresenceJid(participant);
        if (!key) continue;
        if (["available", "composing", "recording", "paused"].includes(state)) {
          presenceCache.set(key, { state, at: Date.now() });
        } else {
          presenceCache.delete(key);
        }
      }
    });
    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) { latestQR = qr; pairingCode = ""; console.log("WhatsApp pairing QR is ready."); }
      if (connection) console.log("WhatsApp connection state: " + connection);
      if (connection === "open") {
        connectionState = "connected";
        latestQR = "";
        pairingCode = "";
        lastError = "";
        console.log(`${BOT_NAME} connected to WhatsApp.`);
      }
      if (connection === "connecting") connectionState = "connecting";
      if (connection === "close") {
        connectionState = "disconnected";
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        lastError = lastDisconnect?.error?.message || "Connection closed";
        console.error("WhatsApp connection closed (status " + (statusCode ?? "unknown") + "): " + lastError);
        if (statusCode !== DisconnectReason.loggedOut) {
          setTimeout(() => { starting = false; startWhatsApp(); }, 5000);
        } else {
          lastError = "Logged out. Clear the saved session volume before pairing again.";
          starting = false;
        }
      }
    });

    
async function knightRequest(endpoint, params = {}, timeout = 60000) {
  if (!API_KEY) throw new Error("KnightBot API key is not configured in Railway.");
  const url = new URL(API_BASE + endpoint);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value).length) url.searchParams.set(key, String(value));
  }
  url.searchParams.set("apikey", API_KEY);
  const response = await fetch(url, {
    method: "GET",
    headers: { "X-API-Key": API_KEY },
    signal: AbortSignal.timeout(timeout)
  });
  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    const detail = contentType.includes("json") ? await response.json().catch(() => ({})) : await response.text().catch(() => "");
    throw new Error(detail.error || detail.message || ("KnightBot returned HTTP " + response.status));
  }
  if (contentType.includes("application/json")) return { json: await response.json(), contentType };
  return { buffer: Buffer.from(await response.arrayBuffer()), contentType };
}

function knightResultText(value) {
  const result = value?.result ?? value;
  if (typeof result === "string") return result;
  if (result?.reply || result?.response || result?.text || result?.message) {
    return String(result.reply || result.response || result.text || result.message);
  }
  return JSON.stringify(result, null, 2).slice(0, 3500);
}

async function geminiChat(prompt, chatId) {
  if (!GEMINI_API_KEY) {
    throw new Error("Gemini is not configured yet. Add GEMINI_API_KEY in Railway Variables.");
  }

  const history = aiChatHistory.get(chatId) || [];
  const contents = [
    ...history,
    { role: "user", parts: [{ text: prompt }] }
  ];

  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(GEMINI_MODEL) + ":generateContent",
    {
      method: "POST",
      headers: {
        "x-goog-api-key": GEMINI_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{
            text: "You are Danny Bot, a helpful, friendly WhatsApp assistant. Be conversational and natural, like a capable general-purpose AI assistant. Be clear, accurate, concise, and age-appropriate. Remember the context within this chat when responding to follow-up messages. Do not claim to have performed actions you cannot perform."
          }]
        },
        contents,
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 1200
        }
      }),
      signal: AbortSignal.timeout(45000)
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data.error?.message || "Gemini API request failed.";
    if (response.status === 429) {
      throw new Error("Gemini free-tier limit reached. Wait a little and try again.");
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error("Gemini rejected the API key. Check GEMINI_API_KEY in Railway Variables.");
    }
    throw new Error("Gemini returned HTTP " + response.status + ": " + String(detail).slice(0, 250));
  }

  const answer = (data.candidates?.[0]?.content?.parts || [])
    .map(part => part.text || "")
    .join("")
    .trim();
  if (!answer) {
    const reason = data.candidates?.[0]?.finishReason;
    throw new Error(reason ? "Gemini did not return text (finish reason: " + reason + ")." : "Gemini returned an empty response.");
  }

  const updatedHistory = [
    ...contents,
    { role: "model", parts: [{ text: answer }] }
  ].slice(-12);
  aiChatHistory.set(chatId, updatedHistory);
  return answer.slice(0, 6000);
}

async function runKnightCommand(sock, jid, cmd, rawArgs) {
  const failUsage = (usage) => sock.sendMessage(jid, { text: "Usage: " + PREFIX + usage });
  const args = rawArgs.trim();
  const splitPipe = (s) => s.split("|").map(x => x.trim());
  const getUrl = (s) => {
    const match = s.match(/https?:\/\/\S+/i);
    if (!match) throw new Error("Include a publicly accessible http(s) URL.");
    return match[0].replace(/[),]+$/, "");
  };
  const sendImage = async (endpoint, params, timeout) => {
    const out = await knightRequest(endpoint, params, timeout);
    if (out.buffer) return sock.sendMessage(jid, { image: out.buffer, caption: "✨ KnightBot result" });
    const download = out.json?.result?.download || out.json?.result?.url || out.json?.download;
    if (download) {
      const fileUrl = new URL(download, API_BASE).toString();
      const file = await fetch(fileUrl, { headers: API_KEY ? { "X-API-Key": API_KEY } : {}, signal: AbortSignal.timeout(timeout || 60000) });
      if (!file.ok) throw new Error("Could not retrieve the generated image.");
      return sock.sendMessage(jid, { image: Buffer.from(await file.arrayBuffer()), caption: "✨ KnightBot result" });
    }
    return sock.sendMessage(jid, { text: knightResultText(out.json) });
  };
  if (cmd === "ai") {
    if (!args) return failUsage("ai <message>");
    const answer = await geminiChat(args, jid);
    return sock.sendMessage(jid, { text: answer });
  }
  if (cmd === "usage") {
    const out = await knightRequest("/api/usage");
    return sock.sendMessage(jid, { text: knightResultText(out.json) });
  }
  if (["yt", "tt", "ig"].includes(cmd)) {
    const url = getUrl(args);
    let parsed;
    try { parsed = new URL(url); } catch { return failUsage(cmd + " <public post URL>"); }
    const host = parsed.hostname.toLowerCase().replace(/^www\\./, "");
    const allowed = {
      yt: ["youtube.com", "youtu.be", "m.youtube.com", "music.youtube.com"],
      tt: ["tiktok.com", "vm.tiktok.com", "vt.tiktok.com"],
      ig: ["instagram.com", "instagr.am"]
    }[cmd];
    if (!allowed.some(domain => host === domain || host.endsWith("." + domain))) {
      return sock.sendMessage(jid, { text: "That link doesn't match the " + cmd.toUpperCase() + " command. Send a public " + cmd.toUpperCase() + " URL." });
    }
    const out = await knightRequest("/api/download", { url, type: "mp4" }, 90000);
    const download = out.json?.result?.download || out.json?.result?.url || out.json?.download;
    if (out.buffer) {
      if (out.buffer.length > 64 * 1024 * 1024) throw new Error("The video is too large to send through WhatsApp.");
      return sock.sendMessage(jid, { video: out.buffer, mimetype: "video/mp4", caption: "Downloaded from " + cmd.toUpperCase() + " · Danny NEXUS" });
    }
    if (!download) return sock.sendMessage(jid, { text: knightResultText(out.json) });
    const fileUrl = new URL(download, API_BASE).toString();
    const file = await fetch(fileUrl, { headers: API_KEY ? { "X-API-Key": API_KEY } : {}, signal: AbortSignal.timeout(90000) });
    if (!file.ok) throw new Error("The media provider could not retrieve that public post.");
    const length = Number(file.headers.get("content-length") || 0);
    if (length > 64 * 1024 * 1024) throw new Error("The video is too large to send through WhatsApp.");
    const buffer = Buffer.from(await file.arrayBuffer());
    if (buffer.length > 64 * 1024 * 1024) throw new Error("The video is too large to send through WhatsApp.");
    return sock.sendMessage(jid, { video: buffer, mimetype: file.headers.get("content-type") || "video/mp4", caption: "Downloaded from " + cmd.toUpperCase() + " · Danny NEXUS" });
  }
  if (cmd === "download") {
    const url = getUrl(args);
    const type = (args.match(/\b(mp3|mp4)\b/i) || [,"mp4"])[1].toLowerCase();
    const out = await knightRequest("/api/download", { url, type }, 60000);
    const download = out.json?.result?.download || out.json?.result?.url || out.json?.download;
    if (!download) return sock.sendMessage(jid, { text: knightResultText(out.json) });
    const fileUrl = new URL(download, API_BASE).toString();
    const file = await fetch(fileUrl, { headers: API_KEY ? { "X-API-Key": API_KEY } : {}, signal: AbortSignal.timeout(60000) });
    if (!file.ok) throw new Error("The download file could not be retrieved.");
    const buffer = Buffer.from(await file.arrayBuffer());
    if (type === "mp3") return sock.sendMessage(jid, { audio: buffer, mimetype: "audio/mpeg", fileName: "download.mp3" });
    return sock.sendMessage(jid, { video: buffer, mimetype: file.headers.get("content-type") || "video/mp4", caption: "Downloaded by Danny Bot" });
  }
  const imageEffects = {
    blur: "/api/img/blur", pixelate: "/api/img/pixelate", grayscale: "/api/img/grayscale",
    circle: "/api/img/circle", upscale: "/api/img/upscale", meme: "/api/img/meme",
    ascii: "/api/img/ascii", colors: "/api/img/colors", removebg: "/api/img/removebg"
  };
  if (imageEffects[cmd]) {
    const url = getUrl(args);
    const params = { url };
    if (cmd === "blur") {
      const n = args.match(/\b(?:level\s*)?(\d{1,3})\b/i);
      if (n) params.level = Math.max(1, Math.min(100, Number(n[1])));
    } else if (cmd === "pixelate") {
      const n = args.match(/\b(?:size\s*)?(\d{1,3})\b/i);
      if (n) params.size = Math.max(2, Math.min(100, Number(n[1])));
    } else if (cmd === "circle") {
      const n = args.match(/\b(?:size\s*)?(\d{2,4})\b/i);
      if (n) params.size = Math.max(64, Math.min(2048, Number(n[1])));
    } else if (cmd === "upscale") {
      const n = args.match(/\b(?:scale\s*)?([2-4])\b/i);
      if (n) params.scale = Number(n[1]);
    } else if (cmd === "meme") {
      const pieces = splitPipe(args);
      if (pieces.length > 1) { params.top = pieces[1] || ""; params.bottom = pieces[2] || ""; }
    } else if (cmd === "ascii") {
      const n = args.match(/\b(?:width\s*)?(\d{2,3})\b/i);
      if (n) params.width = Math.max(20, Math.min(160, Number(n[1])));
      const out = await knightRequest(imageEffects[cmd], params);
      return sock.sendMessage(jid, { text: knightResultText(out.json) });
    } else if (cmd === "colors") {
      const n = args.match(/\b(?:count\s*)?(\d{1,2})\b/i);
      if (n) params.count = Math.max(2, Math.min(12, Number(n[1])));
      const out = await knightRequest(imageEffects[cmd], params);
      return sock.sendMessage(jid, { text: knightResultText(out.json) });
    }
    return sendImage(imageEffects[cmd], params, cmd === "removebg" ? 120000 : 60000);
  }
  const cardRoutes = ["welcome", "goodbye", "rank", "quote", "wanted", "jail"];
  if (cardRoutes.includes(cmd)) {
    const fields = splitPipe(args);
    const params = {};
    if (cmd === "welcome" || cmd === "goodbye") {
      if (fields.length < 4) return failUsage(cmd + " <name>|<group>|<public-photo-url>|<member-count>|<theme>");
      Object.assign(params, { name: fields[0], group: fields[1], pic: fields[2], count: fields[3], theme: fields[4] || "aurora" });
    } else if (cmd === "rank") {
      if (fields.length < 5) return failUsage("rank <name>|<group>|<public-photo-url>|<xp>|<needed>");
      Object.assign(params, { name: fields[0], group: fields[1], pic: fields[2], xp: fields[3], needed: fields[4] });
    } else if (cmd === "wanted") {
      if (fields.length < 3) return failUsage("wanted <public-photo-url>|<crime>|<reward>");
      Object.assign(params, { photo: fields[0], crime: fields[1], reward: fields[2] });
    } else if (cmd === "jail") {
      if (fields.length < 5) return failUsage("jail <public-photo-url>|<crime>|<sentence>|<cell>|<number>");
      Object.assign(params, { photo: fields[0], crime: fields[1], sentence: fields[2], cell: fields[3], number: fields[4] });
    }
    return sendImage("/api/card/" + cmd, params);
  }
  if (cmd === "ytcard") {
    const url = getUrl(args);
    return sendImage("/api/yt/card", { url });
  }
  return false;
}


const GROUP_ADMIN_COMMANDS = ["kick","promote","demote","mute","unmute","tagall","hidetag","admins","groupinfo","link","revoke"];

async function runGroupAdminCommand(sock, msg, jid, cmd, rawArgs, content) {
  if (!jid.endsWith("@g.us") || (!GROUP_ADMIN_COMMANDS.includes(cmd) && cmd !== "online")) return false;
  const send = (text, mentions) => sock.sendMessage(jid, { text, ...(mentions?.length ? { mentions } : {}) });
  const metadata = await sock.groupMetadata(jid);
  const participants = metadata.participants || [];
  if (cmd === "online") {
    const normalize = (value) => String(value || "").replace(/:\d+@/, "@").toLowerCase();
    const targets = participants.flatMap(p => [p.id, p.phoneNumber].filter(Boolean));
    await Promise.allSettled(targets.map(async target => {
      const key = normalize(target);
      if (presenceSubscriptions.has(key)) return;
      presenceSubscriptions.add(key);
      try {
        await sock.presenceSubscribe(target);
      } catch (error) {
        presenceSubscriptions.delete(key);
        console.warn("Presence subscription failed:", error?.message || String(error));
      }
    }));
    // Presence events can arrive after the subscribe request.
    await new Promise(resolve => setTimeout(resolve, 2500));

    const now = Date.now();
    const rows = participants.map((p, i) => {
      const candidates = [p.id, p.phoneNumber].filter(Boolean).map(normalize);
      const entry = candidates.map(key => presenceCache.get(key)).find(Boolean);
      const reported = Boolean(entry && now - entry.at < 120000);
      const isOnline = reported && ["available", "composing", "recording", "paused"].includes(entry.state);
      const mentionId = p.id || p.phoneNumber;
      const label = "@" + String(mentionId || ("member-" + (i + 1))).split("@")[0];
      return { mentionId, label, isOnline, reported, index: i + 1 };
    });
    const onlineCount = rows.filter(row => row.isOnline).length;
    const unknownCount = rows.filter(row => !row.reported).length;
    const lines = rows.map(row =>
      "◦ " + String(row.index).padStart(2, "0") + "  " + row.label +
      "  " + (row.isOnline ? "🟢 ONLINE" : row.reported ? "⚫ OFFLINE" : "⚪ NOT SHARED")
    );
    const message = [
      "╭━━〔 ◈ N E X U S  C O R E 〕━━╮",
      "┃",
      "┃       " + BOT_NAME.toUpperCase(),
      "┃       MODULE : MEMBER STATUS",
      "┃",
      "┣━━〔 GROUP DIRECTORY 〕━━━━━━",
      "┃  ◦ TOTAL MEMBERS : " + participants.length,
      "┃  ◦ ONLINE        : " + onlineCount,
      "┃  ◦ OFFLINE       : " + rows.filter(row => row.reported && !row.isOnline).length,
      "┃  ◦ NOT SHARED    : " + unknownCount,
      "┃",
      "┣━━〔 MEMBER LIST 〕━━━━━━━━━━",
      ...lines.map(line => "┃  " + line),
      "┃",
      "╰━━〔 D A N N Y  N E X U S 〕━━╯",
      unknownCount ? "⚠ WhatsApp did not share presence for " + unknownCount + " member(s). Their status is not confirmed." : "◇ PRESENCE DATA RECEIVED"
    ].join("\n");
    const mentions = rows.map(row => row.mentionId).filter(Boolean);
    await sock.sendMessage(jid, { text: message, ...(mentions.length ? { mentions } : {}) });
    return true;
  }
  const norm = (v) => String(v || "").replace(/:\d+@/, "@").toLowerCase();
  const sender = msg.key.participant || msg.key.participantAlt || msg.key.remoteJidAlt || "";
  const caller = participants.find(p => norm(p.id) === norm(sender) || norm(p.phoneNumber) === norm(sender));
  const callerIsAdmin = caller?.admin === "admin" || caller?.admin === "superadmin";
  if (!callerIsAdmin) { await send("⛔ Only group admins can use this command."); return true; }
  const botIds = [sock.user?.id, sock.user?.lid].filter(Boolean).map(norm);
  const botParticipant = participants.find(p => botIds.includes(norm(p.id)) || botIds.includes(norm(p.phoneNumber)));
  const botIsAdmin = botParticipant?.admin === "admin" || botParticipant?.admin === "superadmin";
  const requireBotAdmin = async () => { if (!botIsAdmin) await send("⚠️ Danny Bot needs to be a group admin to do that."); return botIsAdmin; };
  const ctx = content?.extendedTextMessage?.contextInfo || content?.imageMessage?.contextInfo || content?.videoMessage?.contextInfo || content?.documentMessage?.contextInfo || {};
  const targets = [...new Set((ctx.mentionedJid || []).map(norm))];
  const targetParticipant = (id) => participants.find(p => norm(p.id) === id || norm(p.phoneNumber) === id);
  if (["kick","promote","demote"].includes(cmd)) {
    if (!targets.length) { await send("Usage: ." + cmd + " @member"); return true; }
    if (!(await requireBotAdmin())) return true;
    const participant = targetParticipant(targets[0]);
    if (!participant) { await send("I couldn't find that member. Mention them directly."); return true; }
    if (botIds.includes(norm(participant.id))) { await send("I can't apply that action to myself."); return true; }
    await sock.groupParticipantsUpdate(jid, [participant.id], cmd === "kick" ? "remove" : cmd);
    await send(cmd === "kick" ? "Removed the mentioned member." : (cmd === "promote" ? "Member promoted to admin." : "Member demoted from admin."));
    return true;
  }
  if (cmd === "mute" || cmd === "unmute") {
    if (!(await requireBotAdmin())) return true;
    await sock.groupSettingUpdate(jid, cmd === "mute" ? "announcement" : "not_announcement");
    await send(cmd === "mute" ? "🔇 Group muted. Only admins can send messages." : "🔊 Group unmuted. All members can send messages.");
    return true;
  }
  if (cmd === "tagall" || cmd === "hidetag") {
    const ids = participants.map(p => p.id).filter(Boolean);
    const body = rawArgs.trim();
    const text = (cmd === "tagall" ? "📢 Attention everyone:" : "📢") + (body ? "\n" + body : "") +
      (cmd === "tagall" ? "\n\n" + ids.map((id,i) => (i+1) + ". @" + id.split("@")[0]).join("\n") : "");
    await send(text, ids);
    return true;
  }
  if (cmd === "admins") {
    const admins = participants.filter(p => p.admin === "admin" || p.admin === "superadmin");
    await send("◈ GROUP ADMINS\n" + admins.map((p,i) => (i+1) + ". @" + p.id.split("@")[0]).join("\n"), admins.map(p => p.id));
    return true;
  }
  if (cmd === "groupinfo") {
    const admins = participants.filter(p => p.admin === "admin" || p.admin === "superadmin").length;
    await send("◈ GROUP INFO\nName: " + metadata.subject + "\nMembers: " + participants.length + "\nAdmins: " + admins);
    return true;
  }
  if (cmd === "link") {
    const code = await sock.groupInviteCode(jid);
    await send("🔗 Group invite link:\nhttps://chat.whatsapp.com/" + code);
    return true;
  }
  if (cmd === "revoke") {
    if (!(await requireBotAdmin())) return true;
    const code = await sock.groupRevokeInvite(jid);
    await send("♻️ Invite link reset.\nNew link: https://chat.whatsapp.com/" + code);
    return true;
  }
  return false;
}

const handledMessages = new Set();
    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      console.log(`WhatsApp event: messages.upsert type=${type}, count=${messages?.length || 0}`);
      if (type !== "notify" && type !== "append") return;

      for (const msg of messages || []) {
        try {
          if (!msg.key) continue;
          const jid = msg.key.remoteJid || "";
          const jidType = (value) => String(value || "").split("@")[1] || "unknown";
          const rawOwnIds = [sock.user?.id, sock.user?.lid].filter(Boolean);
          const rawChatIds = [jid, msg.key.remoteJidAlt].filter(Boolean);
          const normalizeJid = (value) => String(value || "").replace(/:\d+@/, "@").toLowerCase();
          console.log("WhatsApp message diagnostic: " + JSON.stringify({
            fromMe: Boolean(msg.key.fromMe),
            hasMessage: Boolean(msg.message),
            messageKeys: Object.keys(msg.message || {}),
            remoteType: jidType(jid),
            alternateRemoteType: jidType(msg.key.remoteJidAlt),
            ownIdTypes: rawOwnIds.map(jidType),
            directJidMatch: rawChatIds.some(chat => rawOwnIds.some(own => normalizeJid(chat) === normalizeJid(own))),
            messageIdPresent: Boolean(msg.key.id)
          }));
          if (!msg.message) continue;
          if (!jid || jid === "status@broadcast" || jid.endsWith("@broadcast")) continue;

          // WhatsApp may identify the same account with either its phone JID
          // (@s.whatsapp.net) or Linked Identity JID (@lid). Match both forms.
          const ownJids = new Set(
            [sock.user?.id, sock.user?.lid]
              .filter(Boolean)
              .map(normalizeJid)
          );
          const chatJids = [jid, msg.key.remoteJidAlt]
            .filter(Boolean)
            .map(normalizeJid);
          let mappedPhoneJid = null;
          if (jid.endsWith("@lid")) {
            try {
              mappedPhoneJid = await sock.signalRepository?.lidMapping?.getPNForLID?.(normalizeJid(jid));
            } catch (mappingError) {
              console.log("WhatsApp LID mapping lookup unavailable:", mappingError.message || String(mappingError));
            }
          }
          const isSelfChat =
            chatJids.some((chatJid) => ownJids.has(chatJid)) ||
            Boolean(mappedPhoneJid && ownJids.has(normalizeJid(mappedPhoneJid)));
          console.log("WhatsApp self-chat routing: " + JSON.stringify({
            lidMappingAvailable: Boolean(sock.signalRepository?.lidMapping?.getPNForLID),
            lidMappedToOwnAccount: Boolean(mappedPhoneJid && ownJids.has(normalizeJid(mappedPhoneJid))),
            isSelfChat
          }));

          // Ignore ordinary messages sent to other people. WhatsApp can route
          // the account's own private self-chat through a LID that Baileys cannot
          // map back to the phone JID; allow command-prefixed messages in that
          // private LID path as a fallback. Group commands remain supported.
          if (msg.key.fromMe && !isSelfChat && !jid.endsWith("@g.us") && !jid.endsWith("@lid")) continue;

          // Append events may include old chat history; don't replay old commands.
          const messageTime = Number(msg.messageTimestamp || 0);
          if (type === "append" && messageTime && (Date.now() / 1000 - messageTime) > 120) continue;

          const messageId = msg.key.id;
          if (messageId && handledMessages.has(messageId)) continue;

          let content = msg.message;
          while (content?.ephemeralMessage?.message || content?.viewOnceMessage?.message || content?.viewOnceMessageV2?.message) {
            content = content.ephemeralMessage?.message || content.viewOnceMessage?.message || content.viewOnceMessageV2?.message;
          }
          const text = content?.conversation ||
            content?.extendedTextMessage?.text ||
            content?.imageMessage?.caption ||
            content?.videoMessage?.caption ||
            content?.documentMessage?.caption ||
            content?.buttonsResponseMessage?.selectedButtonId ||
            content?.listResponseMessage?.singleSelectReply?.selectedRowId ||
            content?.templateButtonReplyMessage?.selectedId || "";
          console.log(`WhatsApp message received: fromMe=${Boolean(msg.key.fromMe)}, selfChat=${isSelfChat}, textCommand=${text.startsWith(PREFIX)}`);
          if (!text.startsWith(PREFIX)) continue;

          const commandParts = text.slice(PREFIX.length).trim().split(/\s+/);
          const cmd = (commandParts.shift() || "").toLowerCase();
          const rawArgs = commandParts.join(" ");
          const supported = ["ping", "menu", "help", "ai", "vv", "download", "yt", "tt", "ig", "usage", "blur", "pixelate", "grayscale", "circle", "upscale", "meme", "ascii", "colors", "removebg", "welcome", "goodbye", "rank", "quote", "wanted", "jail", "ytcard", ...GROUP_ADMIN_COMMANDS, "online", ...EXTRA_COMMANDS];
          if (!supported.includes(cmd)) continue;

          if (messageId) {
            handledMessages.add(messageId);
            if (handledMessages.size > 500) handledMessages.delete(handledMessages.values().next().value);
          }

          const groupCommandHandled = await runGroupAdminCommand(sock, msg, jid, cmd, rawArgs, content);
          if (groupCommandHandled) continue;

          if (cmd === "vv") {
            const contextInfo =
              content?.extendedTextMessage?.contextInfo ||
              content?.imageMessage?.contextInfo ||
              content?.videoMessage?.contextInfo ||
              content?.documentMessage?.contextInfo;
            const quoted = contextInfo?.quotedMessage;
            if (!quoted) {
              await sock.sendMessage(jid, { text: "Reply to a message with .vv to check whether it is marked view-once. This command only checks message metadata; it does not save or bypass view-once media." });
            } else {
              let quotedContent = quoted;
              let isViewOnce = false;
              while (quotedContent) {
                if (quotedContent.viewOnceMessage?.message) {
                  isViewOnce = true;
                  quotedContent = quotedContent.viewOnceMessage.message;
                } else if (quotedContent.viewOnceMessageV2?.message) {
                  isViewOnce = true;
                  quotedContent = quotedContent.viewOnceMessageV2.message;
                } else if (quotedContent.ephemeralMessage?.message) {
                  quotedContent = quotedContent.ephemeralMessage.message;
                } else {
                  break;
                }
              }
              const mediaType = quotedContent?.imageMessage ? "image" :
                quotedContent?.videoMessage ? "video" :
                quotedContent?.audioMessage ? "audio" :
                quotedContent?.documentMessage ? "document" : "unknown media";
              const reply = isViewOnce
                ? "Detected a view-once " + mediaType + ". WhatsApp restricts saving this media. Ask the sender to resend it as a regular photo or video if you need a copy."
                : "The quoted message does not appear to be marked view-once (" + mediaType + "). Use WhatsApp's normal save/export options only for media you have permission to keep.";
              await sock.sendMessage(jid, { text: reply });
            }
          } else if (cmd === "ping") {
            await sock.sendMessage(jid, { text: "Pong! 🏓 Danny Bot is online." });
            console.log("Danny Bot replied to .ping");
          } else if (cmd === "menu" || cmd === "help") {
            await sock.sendMessage(jid, { text: nexusMenu() });
            console.log("Danny Bot replied to NEXUS menu/help command");

          } else {
            try {
              // Route anime trivia directly so unrelated API handlers cannot
              // interrupt the in-memory quiz and answer flow.
              let handled = false;
              if (cmd === "animequiz" || cmd === "animeanswer") {
                handled = await runExtraCommand(sock, jid, cmd, rawArgs);
              } else {
                handled = await runKnightCommand(sock, jid, cmd, rawArgs);
                if (!handled) handled = await runExtraCommand(sock, jid, cmd, rawArgs);
              }
              if (!handled) await sock.sendMessage(jid, { text: "That command isn't available. Send " + PREFIX + "menu to see commands." });
            } catch (apiError) {
              console.error("Danny Bot command failed:", apiError.message || String(apiError));
              await sock.sendMessage(jid, { text: "Command error: " + (apiError.message || "request failed") });
            }
          }
        } catch (err) {
          console.error("WhatsApp command handler error:", err.message || err);
        }
      }
    });
  } catch (err) {
    lastError = err.message || String(err);
    console.error("WhatsApp startup failed:", err);
    starting = false;
    setTimeout(startWhatsApp, 10000);
  }
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`${BOT_NAME} dashboard/API listening on ${PORT}`);
  startWhatsApp();
});
