const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders
    }
  });
}

async function verifyTelegramInitData(initData, botToken, maxAgeSeconds = 86400) {
  if (!initData || !botToken) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");

  if (!hash) return null;
  params.delete("hash");

  const entries = [...params.entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  );

  const check = entries.map(([k, v]) => `${k}=${v}`).join("\n");
  const enc = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const secret = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(botToken)
  );

  const validation = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const sig = await crypto.subtle.sign(
    "HMAC",
    validation,
    enc.encode(check)
  );

  const calculated = [...new Uint8Array(sig)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");

  if (calculated.length !== hash.length) return null;

  let diff = 0;
  for (let i = 0; i < hash.length; i++) {
    diff |= calculated.charCodeAt(i) ^ hash.charCodeAt(i);
  }

  if (diff) return null;

  const authDate = Number(params.get("auth_date"));

  if (
    !Number.isFinite(authDate) ||
    Math.abs(Date.now() / 1000 - authDate) > maxAgeSeconds
  ) return null;

  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({ ok: true });
    }

    if (url.pathname === "/api/analyze" && request.method === "POST") {
      try {
        // تایید هویت تلگرام (با اجازه تست موقت)
        const user = await verifyTelegramInitData(
          request.headers.get("X-Telegram-Init-Data"),
          env.TELEGRAM_BOT_TOKEN
        );

        let currentUser = user;
        if (!currentUser?.id) {
            currentUser = { id: "test-user-123", first_name: "Tester" };
        }

        const data = await request.formData();
        const audio = data.get("audio");

        if (!(audio instanceof File) || !audio.size) {
          return json({ error: "فایل صوتی معتبر نیست." }, 400);
        }

        const audioBuffer = await audio.arrayBuffer();

        // 🧠 استفاده از مدل Whisper کلودفلر برای تبدیل صدا به متن
        const transcription = await env.AI.run("@cf/openai/whisper-large-v3-turbo", {
          audio: [...new Uint8Array(audioBuffer)]
        });

        const text = transcription.text || "";

        // تحلیل احساسات ساده بر اساس متن استخراج شده
        let emotionName = "خنثی";
        let emoji = "😐";
        
        if (text.includes("خوشحال") || text.includes("عالی") || text.includes("خوب") || text.includes("happy")) {
            emotionName = "شادی"; emoji = "😊";
        } else if (text.includes("غمگین") || text.includes("بد") || text.includes("ناراحت") || text.includes("sad")) {
            emotionName = "غم"; emoji = "😢";
        } else if (text.includes("عصبانی") || text.includes("خشم") || text.includes("angry")) {
            emotionName = "خشم"; emoji = "😠";
        }

        const emotions = [
            { name: emotionName, emoji: emoji, percent: 100 }
        ];

        const output = {
          dominant: emotions[0],
          allEmotions: emotions,
          timestamp: new Date().toISOString(),
          fileSize: audio.size,
          fileName: audio.name || "audio"
        };

        // ذخیره در دیتابیس
        await env.DB.prepare(
          "INSERT INTO analyses (telegram_user_id, filename, emotions_json, created_at) VALUES (?, ?, ?, ?)"
        ).bind(
          String(currentUser.id),
          output.fileName,
          JSON.stringify(emotions),
          output.timestamp
        ).run();

        return json(output);

      } catch (e) {
        console.error(e);
        return json({ error: "خطای داخلی تحلیل: " + e.message }, 500);
      }
    }

    if (url.pathname === "/api/history" && request.method === "GET") {
      try {
        const user = await verifyTelegramInitData(
          request.headers.get("X-Telegram-Init-Data"),
          env.TELEGRAM_BOT_TOKEN
        );

        let currentUser = user;
        if (!currentUser?.id) {
            currentUser = { id: "test-user-123" };
        }

        const rows = await env.DB.prepare(
          "SELECT id, filename, emotions_json, created_at FROM analyses WHERE telegram_user_id = ? ORDER BY id DESC LIMIT 50"
        ).bind(String(currentUser.id)).all();

        return json({ history: rows.results || [] });

      } catch (e) {
        console.error(e);
        return json({ error: "خطا در تاریخچه." }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
