require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const pino = require("pino");
const QRCode = require("qrcode");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT || 3000);
const PREFIX = process.env.BOT_PREFIX || ".";
const BOT_NAME = process.env.BOT_NAME || "Danny Bot";
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, "..", "data", "auth");
const API_BASE = (process.env.KNIGHTBOT_BASE_URL || "https://knightbotapi.stream").replace(/\/+$/, "");
const API_KEY = process.env.KNIGHTBOT_API_KEY || "";

let sock;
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
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try { ({ version } = await fetchLatestBaileysVersion()); } catch {}
    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: "silent" }),
      browser: [BOT_NAME, "Chrome", "1.0.0"],
      printQRInTerminal: false,
      markOnlineOnConnect: false
    });

    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) { latestQR = qr; pairingCode = ""; }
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
        if (statusCode !== DisconnectReason.loggedOut) {
          setTimeout(() => { starting = false; startWhatsApp(); }, 5000);
        } else {
          lastError = "Logged out. Clear the saved session volume before pairing again.";
          starting = false;
        }
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      // Normal incoming chats arrive as "notify". Messages sent by the linked
      // account to its own "Message yourself" chat can arrive as "append".
      if (type !== "notify" && type !== "append") return;
      for (const msg of messages) {
        if (!msg.message) continue;
        // Ignore unrelated appended history; accept the linked phone's own
        // messages so its self-chat can be used to issue commands.
        if (type === "append" && !msg.key.fromMe) continue;
        const jid = msg.key.remoteJid;
        if (!jid || jid === "status@broadcast") continue;
        const text = msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.imageMessage?.caption || "";
        if (!text.startsWith(PREFIX)) continue;
        const [command] = text.slice(PREFIX.length).trim().split(/\s+/);
        const cmd = (command || "").toLowerCase();
        if (cmd === "ping") await sock.sendMessage(jid, { text: "Pong! 🏓 Danny Bot is online." }, { quoted: msg });
        else if (cmd === "menu" || cmd === "help") {
          await sock.sendMessage(jid, { text:
            `🤖 *${BOT_NAME}*\n\n` +
            `${PREFIX}menu - Show commands\n${PREFIX}ping - Check bot status\n${PREFIX}help - Help\n\n` +
            `More features will be added as API routes are integrated.`
          }, { quoted: msg });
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
