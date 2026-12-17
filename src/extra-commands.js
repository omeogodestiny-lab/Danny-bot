const QRCode = require("qrcode");

const fetchJson = async (url, timeout = 15000) => {
  const response = await fetch(url, {
    headers: { "User-Agent": "DannyBot/1.0 (WhatsApp utility bot)" },
    signal: AbortSignal.timeout(timeout)
  });
  if (!response.ok) throw new Error("Provider returned HTTP " + response.status);
  return response.json();
};
const clean = (s) => String(s || "").replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
const usage = (sock, jid, text) => sock.sendMessage(jid, { text: "Usage: ." + text });
const clip = (s, n = 3500) => String(s || "").slice(0, n);

const animeQuizQuestions = require("./anime-questions");
const activeAnimeQuizzes = new Map();
const animeQuizScores = new Map();
const usedAnimeQuestions = new Map();

async function runExtraCommand(sock, jid, cmd, rawArgs, ctx = {}) {
  const args = String(rawArgs || "").trim();
  const send = (text) => sock.sendMessage(jid, { text: clip(text) });
  const need = (syntax) => usage(sock, jid, syntax);
  const encode = encodeURIComponent;

  if (cmd === "song" || cmd === "lyrics") {
    if (!args) return need(cmd + " <song title or artist>");
    if (cmd === "song") {
      const params = new URLSearchParams({
        f: "json",
        dataview: "links",
        search: args,
        search_type: "all",
        lic: "by",
        limit: "8"
      });
      const response = await fetch("https://ccmixter.org/api/query?" + params.toString(), {
        headers: { "User-Agent": "DannyBot/1.0 (WhatsApp music assistant)", "Accept": "application/json" },
        signal: AbortSignal.timeout(18000)
      });
      if (!response.ok) throw new Error("ccMixter music search is temporarily unavailable (HTTP " + response.status + ").");
      const data = await response.json();
      const rows = Array.isArray(data) ? data : (data.results || data.records || data.data || data.rows || []);
      if (!Array.isArray(rows) || !rows.length) return send("◈ NEXUS SONG\nNo CC BY downloadable tracks matched that search. Try another title, genre or artist.");
      const findField = (obj, names) => {
        if (!obj || typeof obj !== "object") return "";
        for (const name of names) if (typeof obj[name] === "string" && obj[name].trim()) return obj[name].trim();
        return "";
      };
      const track = rows.find(row => findField(row, ["download_url", "download", "file_url", "url"])) || rows[0];
      const audioUrl = findField(track, ["download_url", "download", "file_url"]);
      const title = clean(findField(track, ["upload_name", "name", "title"]) || "Untitled track");
      const artist = clean(findField(track, ["user_real_name", "artist_name", "user_name", "artist"]) || "ccMixter artist");
      const pageUrl = findField(track, ["upload_url", "page_url", "permalink"]) || (track.upload_id ? "https://ccmixter.org/files/" + encodeURIComponent(findField(track, ["user_name"]) || "artist") + "/" + encodeURIComponent(String(track.upload_id)) : "https://ccmixter.org");
      if (!audioUrl || !/^https?:\/\//i.test(audioUrl)) {
        return send("◈ NEXUS SONG\nFound: " + title + " — " + artist + "\nI couldn't resolve a direct download for this result. Track page: " + pageUrl);
      }
      const audioResponse = await fetch(audioUrl, {
        headers: { "User-Agent": "DannyBot/1.0 (WhatsApp music assistant)" },
        signal: AbortSignal.timeout(45000)
      });
      if (!audioResponse.ok) throw new Error("The artist's audio download is unavailable right now.");
      const contentType = audioResponse.headers.get("content-type") || "";
      if (!contentType.startsWith("audio/") && !/\.mp3(?:$|\?)/i.test(audioUrl)) {
        return send("◈ NEXUS SONG\nFound: " + title + " — " + artist + "\nThe provider did not return an audio file. Track page: " + pageUrl);
      }
      const declaredSize = Number(audioResponse.headers.get("content-length") || 0);
      if (declaredSize > 15 * 1024 * 1024) return send("That track is too large to attach in WhatsApp. Track page: " + pageUrl);
      const audioBuffer = Buffer.from(await audioResponse.arrayBuffer());
      if (!audioBuffer.length || audioBuffer.length > 15 * 1024 * 1024) return send("The audio file is too large or unavailable for a WhatsApp attachment. Track page: " + pageUrl);
      const fileName = (title + " - " + artist).replace(/[^a-z0-9 _-]/gi, "").trim().slice(0, 100) || "Danny-song";
      await send("◈ NEXUS SONG\n" + title + " — " + artist + "\nLicence: Creative Commons Attribution (CC BY)\nSource: " + pageUrl + "\nPlease keep this credit when sharing.");
      return sock.sendMessage(jid, { audio: audioBuffer, mimetype: contentType.includes("mpeg") ? "audio/mpeg" : (contentType || "audio/mpeg"), fileName: fileName + ".mp3", ptt: false });
    }
    const response = await fetch("https://api.deezer.com/search?q=" + encode(args) + "&limit=3", {
      headers: { "User-Agent": "DannyBot/1.0 (music search)" },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error("Music search is temporarily unavailable (HTTP " + response.status + ").");
    const data = await response.json();
    const tracks = (data.data || []).filter(t => t.title && t.artist?.name);
    if (!tracks.length) return send("No matching songs found. Try adding the artist name.");
    const lookup = await fetch("https://lrclib.net/api/v2/search?q=" + encode(args), {
      headers: { "User-Agent": "DannyBot/1.0 (WhatsApp music assistant; https://github.com/omeogodestiny-lab/danny-bot)" },
      signal: AbortSignal.timeout(15000)
    });
    if (lookup.status === 429) throw new Error("LRCLIB is rate-limiting requests. Try again in a little while.");
    if (!lookup.ok) throw new Error("LRCLIB lookup failed (HTTP " + lookup.status + ").");
    const records = await lookup.json();
    const record = Array.isArray(records) ? records.find(x => x.trackName && x.artistName && (x.hasPlainLyrics || x.hasSyncedLyrics)) : null;
    if (!record) return send("No lyrics record found for that search. Try the exact song title and artist.");
    const geniusSearch = "https://genius.com/search?q=" + encode(record.trackName + " " + record.artistName);
    return send("◈ NEXUS LYRICS LOOKUP\nSong: " + record.trackName + "\nArtist: " + record.artistName +
      "\nAlbum: " + (record.albumName || "Unknown") + "\nLyrics record: found on LRCLIB" +
      "\n\nOpen the lyrics page: " + geniusSearch +
      "\n\nDanny Bot links to the lyrics provider rather than reproducing full copyrighted lyrics.");
  }

  if (cmd === "weather") {
    if (!args) return need("weather <city>");
    const geo = await fetchJson("https://geocoding-api.open-meteo.com/v1/search?name=" + encode(args) + "&count=1&language=en&format=json");
    const place = geo.results?.[0];
    if (!place) return send("I couldn't find that place. Try a city name.");
    const w = await fetchJson("https://api.open-meteo.com/v1/forecast?latitude=" + place.latitude + "&longitude=" + place.longitude + "&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto");
    const c = w.current || {};
    const labels = {0:"Clear",1:"Mostly clear",2:"Partly cloudy",3:"Overcast",45:"Fog",48:"Depositing rime fog",51:"Light drizzle",53:"Drizzle",55:"Heavy drizzle",61:"Light rain",63:"Rain",65:"Heavy rain",71:"Light snow",73:"Snow",75:"Heavy snow",80:"Rain showers",81:"Rain showers",82:"Heavy rain showers",95:"Thunderstorm",96:"Thunderstorm with hail",99:"Thunderstorm with hail"};
    return send("🌦️ Weather — " + place.name + (place.country ? ", " + place.country : "") + "\n" +
      (labels[c.weather_code] || "Conditions unavailable") + "\n" +
      "Temperature: " + c.temperature_2m + "°C (feels " + c.apparent_temperature + "°C)\n" +
      "Humidity: " + c.relative_humidity_2m + "%\nWind: " + c.wind_speed_10m + " km/h\n" +
      "Today: " + w.daily.temperature_2m_min[0] + "°–" + w.daily.temperature_2m_max[0] + "°C\n" +
      "Rain chance: " + w.daily.precipitation_probability_max[0] + "%\nData: Open-Meteo");
  }

  if (cmd === "translate") {
    const parts = args.split("|");
    if (parts.length < 2 || !parts[0] || !parts.slice(1).join("|").trim()) return need("translate <target-language-code>|<text>");
    const target = parts.shift().toLowerCase();
    const text = parts.join("|").trim();
    const data = await fetchJson("https://api.mymemory.translated.net/get?q=" + encode(text) + "&langpair=auto%7C" + encode(target));
    if (data.responseStatus !== 200) throw new Error(data.responseDetails || "Translation unavailable.");
    return send("🌐 Translation (" + (data.responseData?.detectedLanguage || "auto") + " → " + target + ")\n" + data.responseData.translatedText + "\n\nProvider: MyMemory");
  }

  if (cmd === "anime") {
    if (!args) return need("anime <title>");
    const data = await fetchJson("https://api.jikan.moe/v4/anime?q=" + encode(args) + "&limit=1");
    const a = data.data?.[0];
    if (!a) return send("No anime found.");
    return send("🎌 " + a.title + (a.title_english ? " (" + a.title_english + ")" : "") +
      "\nType: " + (a.type || "Unknown") + " · Episodes: " + (a.episodes ?? "?") +
      "\nScore: " + (a.score ?? "N/A") + "\nStatus: " + (a.status || "Unknown") +
      "\nSynopsis: " + clip(a.synopsis || "No synopsis available.", 1200) + "\n" + a.url);
  }

  if (cmd === "waifu") {
    const data = await fetchJson("https://nekos.best/api/v2/waifu");
    const waifu = data.results?.[0];
    if (!waifu?.url) throw new Error("The waifu image provider returned no image. Try again shortly.");

    const imageResponse = await fetch(waifu.url, {
      headers: { "User-Agent": "DannyBot/1.0" },
      signal: AbortSignal.timeout(20000)
    });
    if (!imageResponse.ok) throw new Error("Could not download the anime image. Try again shortly.");

    const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
    const details =
      (waifu.anime_name ? "Anime: " + waifu.anime_name + "\\n" : "") +
      (waifu.artist_name ? "Artist: " + waifu.artist_name + "\\n" : "");
    const caption = "◈ NEXUS WAIFU\\n" + details + "Source: nekos.best";
    return sock.sendMessage(jid, { image: imageBuffer, caption });
  }

  if (cmd === "github") {
    if (!args) return need("github <username or owner/repository>");
    const isRepo = args.includes("/");
    const url = isRepo ? "https://api.github.com/repos/" + args.split("/").map(encodeURIComponent).join("/") : "https://api.github.com/users/" + encodeURIComponent(args);
    const d = await fetchJson(url);
    if (isRepo) return send("🐙 " + d.full_name + "\n" + (d.description || "No description") +
      "\n⭐ " + d.stargazers_count + " · Forks " + d.forks_count + " · Issues " + d.open_issues_count +
      "\nLanguage: " + (d.language || "Unknown") + "\n" + d.html_url);
    return send("🐙 " + d.login + "\n" + (d.name || "") + "\n" + (d.bio || "No bio") +
      "\nFollowers: " + d.followers + " · Repositories: " + d.public_repos + "\n" + d.html_url);
  }

  if (cmd === "define" || cmd === "dictionary") {
    if (!args) return need("define <word>");
    const d = await fetchJson("https://api.dictionaryapi.dev/api/v2/entries/en/" + encode(args));
    const entry = d[0];
    const meaning = entry?.meanings?.[0];
    const def = meaning?.definitions?.[0];
    if (!def) return send("No definition found.");
    return send("📖 " + entry.word + (entry.phonetic ? " " + entry.phonetic : "") +
      "\n" + (meaning.partOfSpeech || "") + "\n" + def.definition +
      (def.example ? "\nExample: " + def.example : "") +
      (def.synonyms?.length ? "\nSynonyms: " + def.synonyms.slice(0, 6).join(", ") : ""));
  }

  if (cmd === "joke") {
    const d = await fetchJson("https://v2.jokeapi.dev/joke/Any?safe-mode");
    return send(d.type === "twopart" ? "😄 " + clean(d.setup) + "\n" + clean(d.delivery) : "😄 " + clean(d.joke));
  }

  if (cmd === "fact") {
    const d = await fetchJson("https://uselessfacts.jsph.pl/api/v2/facts/random?language=en");
    return send("💡 " + d.text);
  }

  if (cmd === "animequiz") {
    if (args.toLowerCase() === "stop") {
      activeAnimeQuizzes.delete(jid);
      return send("◈ ANIME TRIVIA\nQuiz stopped. Your score is " + (animeQuizScores.get(jid) || 0) + ". Start again with .animequiz");
    }
    const animeNames = [...new Set(animeQuizQuestions.map(q => q.anime))].sort();
    if (args.toLowerCase() === "list") {
      return send("╭━━〔 ◈ ANIME DATABASE 〕━━╮\n" + animeNames.map((name, i) => (i + 1) + ". " + name).join("\n") +
        "\n\n" + animeQuizQuestions.length + " original questions across " + animeNames.length + " anime.\nUse .animequiz <anime name> to choose a series.");
    }
    const selectedAnime = args ? animeNames.find(name => name.toLowerCase() === args.toLowerCase()) : null;
    if (args && !selectedAnime) {
      const match = animeNames.find(name => name.toLowerCase().includes(args.toLowerCase()));
      if (!match) return send("Anime not found in Danny's trivia bank. Use .animequiz list to see all " + animeNames.length + " series.");
    }
    const animeFilter = selectedAnime || (args ? animeNames.find(name => name.toLowerCase().includes(args.toLowerCase())) : null);
    const pool = animeQuizQuestions.map((q, i) => ({ q, i })).filter(item => !animeFilter || item.q.anime === animeFilter);
    const usedKey = jid + "|" + (animeFilter || "ALL");
    let used = usedAnimeQuestions.get(usedKey) || [];
    if (used.length >= pool.length) { used = []; usedAnimeQuestions.set(usedKey, used); }
    const available = pool.filter(item => !used.includes(item.i));
    const picked = available[Math.floor(Math.random() * available.length)];
    const index = picked.i;
    const question = picked.q;
    used = [...used, index];
    usedAnimeQuestions.set(usedKey, used);
    activeAnimeQuizzes.set(jid, { index, usedKey });
    const letters = ["A", "B", "C", "D"];
    return send("╭━━〔 ◈ N E X U S  A N I M E 〕━━╮\n┃  ◦ ANIME TRIVIA CHALLENGE\n┃  ◦ Series: " + question.anime + "\n┃  ◦ Difficulty: " + question.difficulty.toUpperCase() + "\n┃  ◦ Score: " + (animeQuizScores.get(jid) || 0) + "\n┃\n┃  " + question.q + "\n┃\n" +
      question.a.map((option, i) => "┃  " + letters[i] + ") " + option).join("\n") +
      "\n┃\n╰━━〔 D A N N Y  N E X U S 〕━━╯\nAnswer: .animeans A/B/C/D");
  }

  if (cmd === "animeanswer" || cmd === "animeans") {
    const active = activeAnimeQuizzes.get(jid);
    if (!active) return send("No active anime question. Start one with .animequiz");
    const answer = args.trim().toUpperCase();
    if (!/^[ABCD]$/.test(answer)) return need("animeans <A|B|C|D>");
    const question = animeQuizQuestions[active.index];
    const selected = answer.charCodeAt(0) - 65;
    const correct = selected === question.correct;
    const score = (animeQuizScores.get(jid) || 0) + (correct ? 1 : 0);
    animeQuizScores.set(jid, score);
    activeAnimeQuizzes.delete(jid);
    return send((correct ? "✅ Correct!" : "❌ Not quite!") + "\nAnime: " + question.anime + " · " + question.difficulty.toUpperCase() +
      "\nCorrect answer: " + ["A", "B", "C", "D"][question.correct] + ") " + question.a[question.correct] +
      "\nYour score: " + score + "\n\nNext question: .animequiz");
  }

  if (cmd === "trivia") {
    const d = await fetchJson("https://opentdb.com/api.php?amount=1&type=multiple&encode=url3986");
    const q = d.results?.[0];
    if (!q) return send("Trivia is temporarily unavailable.");
    const answers = [q.correct_answer, ...q.incorrect_answers].sort(() => Math.random() - 0.5);
    return send("🧠 " + decodeURIComponent(q.question) + "\n\n" + answers.map((a, i) => (i + 1) + ". " + decodeURIComponent(a)).join("\n") +
      "\n\nAnswer: " + decodeURIComponent(q.correct_answer) + "\nCategory: " + decodeURIComponent(q.category));
  }

  if (cmd === "currency") {
    const p = args.toUpperCase().split(/\s+/);
    if (p.length !== 3 || !Number.isFinite(Number(p[0]))) return need("currency <amount> <FROM> <TO>  (example: currency 20 EUR NGN)");
    const [amount, from, to] = p;
    const d = await fetchJson("https://api.frankfurter.dev/v1/latest?base=" + encode(from) + "&symbols=" + encode(to));
    const rate = d.rates?.[to];
    if (!rate) return send("Currency code not recognised.");
    return send("💱 " + amount + " " + from + " = " + (Number(amount) * rate).toFixed(2) + " " + to +
      "\nRate date: " + d.date + "\nSource: Frankfurter / ECB reference rates");
  }

  if (cmd === "qr") {
    if (!args) return need("qr <text or URL>");
    const buffer = await QRCode.toBuffer(args, { type: "png", width: 640, margin: 2 });
    return sock.sendMessage(jid, { image: buffer, caption: "QR code generated by Danny Bot" });
  }

  if (cmd === "country") {
    if (!args) return need("country <name>");
    const d = await fetchJson("https://restcountries.com/v3.1/name/" + encode(args) + "?fields=name,capital,region,population,flags,currencies,languages");
    const c = d[0];
    if (!c) return send("Country not found.");
    return send("🌍 " + c.name.common + "\nCapital: " + (c.capital || ["Unknown"]).join(", ") +
      "\nRegion: " + c.region + "\nPopulation: " + Number(c.population || 0).toLocaleString() +
      "\nCurrencies: " + Object.keys(c.currencies || {}).join(", ") +
      "\nLanguages: " + Object.values(c.languages || {}).join(", "));
  }

  if (cmd === "pokemon") {
    if (!args) return need("pokemon <name or number>");
    const d = await fetchJson("https://pokeapi.co/api/v2/pokemon/" + encode(args.toLowerCase()));
    return send("⚡ #" + d.id + " " + d.name.toUpperCase() + "\nType: " + d.types.map(x => x.type.name).join(", ") +
      "\nHeight: " + d.height / 10 + " m · Weight: " + d.weight / 10 + " kg" +
      "\nAbilities: " + d.abilities.map(x => x.ability.name).join(", "));
  }

  if (cmd === "advice") {
    const d = await fetchJson("https://api.adviceslip.com/advice");
    return send("💬 " + d.slip.advice);
  }

  if (cmd === "goodnight" || cmd === "goodmorning") {
    return send(cmd === "goodnight" ? "🌙 Good night! Rest well and take it easy tomorrow." : "☀️ Good morning! Hope your day goes well.");
  }

  if (cmd === "eightball") {
    if (!args) return need("8ball <question>");
    const replies = ["Definitely.", "Very likely.", "Looks promising.", "Ask again later.", "Not sure yet.", "Probably not.", "Unlikely.", "I wouldn't count on it."];
    return send("🎱 " + replies[Math.floor(Math.random() * replies.length)]);
  }

  if (cmd === "compliment") {
    const lines = ["You're making progress — keep going.", "Your effort deserves credit.", "You bring a useful perspective.", "Keep being curious and learning.", "You handled that better than you think."];
    return send("✨ " + lines[Math.floor(Math.random() * lines.length)]);
  }

  if (cmd === "reverse") {
    if (!args) return need("reverse <text>");
    return send(args.split("").reverse().join(""));
  }

  if (cmd === "url") {
    if (!args) return need("url <URL>");
    let u;
    try { u = new URL(args); } catch { return send("That doesn't look like a valid URL."); }
    if (!["http:", "https:"].includes(u.protocol)) return send("Only http and https links are supported.");
    return send("🔗 " + u.href + "\nHost: " + u.hostname + "\nProtocol: " + u.protocol.replace(":", ""));
  }

  if (cmd === "news") {
    const rss = await fetch("https://feeds.bbci.co.uk/news/world/rss.xml", { headers: { "User-Agent": "DannyBot/1.0" }, signal: AbortSignal.timeout(15000) });
    if (!rss.ok) throw new Error("News feed unavailable.");
    const xml = await rss.text();
    const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 5);
    const headlines = items.map((m, i) => {
      const title = clean((m[1].match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>|<title>([\s\S]*?)<\/title>/) || []).slice(1).find(Boolean) || "");
      const link = clean((m[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "");
      return (i + 1) + ". " + title + (link ? "\n" + link : "");
    }).filter(x => x.length > 4);
    return send("📰 Latest world headlines\n\n" + headlines.join("\n\n") + "\n\nSource: BBC News RSS");
  }

  return false;
}

const EXTRA_COMMANDS = [
  "weather","translate","anime","animequiz","animeanswer","animeans","waifu","song","lyrics","github","define","dictionary","joke","fact","trivia","currency","qr",
  "country","pokemon","advice","goodnight","goodmorning","eightball","compliment","reverse","url","news"
];

module.exports = { runExtraCommand, EXTRA_COMMANDS };
