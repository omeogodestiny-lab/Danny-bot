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
  fetchLatestWaWebVersion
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
    return res.json({
      ok: true,
      command: commandText,
      reply: `🤖 *${BOT_NAME}*\n\n` +
        `${PREFIX}menu - Show commands\n${PREFIX}ping - Check bot status\n${PREFIX}help - Help\n\n` +
        "More features will be added as API routes are integrated."
    });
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
    console.log("Starting WhatsApp client; auth directory: " + AUTH_DIR);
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

          // Ignore messages sent by this account to other people, but allow
          // commands in the account's own "Message yourself" chat.
          if (msg.key.fromMe && !isSelfChat && !jid.endsWith("@g.us")) continue;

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
            content?.videoMessage?.caption || "";
          console.log(`WhatsApp message received: fromMe=${Boolean(msg.key.fromMe)}, selfChat=${isSelfChat}, textCommand=${text.startsWith(PREFIX)}`);
          if (!text.startsWith(PREFIX)) continue;

          const [command] = text.slice(PREFIX.length).trim().split(/\s+/);
          const cmd = (command || "").toLowerCase();
          if (!["ping", "menu", "help"].includes(cmd)) continue;

          if (messageId) {
            handledMessages.add(messageId);
            if (handledMessages.size > 500) handledMessages.delete(handledMessages.values().next().value);
          }

          if (cmd === "ping") {
            await sock.sendMessage(jid, { text: "Pong! 🏓 Danny Bot is online." });
            console.log("Danny Bot replied to .ping");
          } else {
            await sock.sendMessage(jid, { text:
              `🤖 *${BOT_NAME}*\n\n` +
              `${PREFIX}menu - Show commands\n${PREFIX}ping - Check bot status\n${PREFIX}help - Help\n\n` +
              "More features will be added as API routes are integrated."
            });
            console.log("Danny Bot replied to menu/help command");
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
