// netlify/functions/daily-article.mjs
// 「她愈」每日科普：后端每天自动生成一篇科普并缓存到 Netlify Blobs（服务器端存储）
// 逻辑：当天首次请求时生成并缓存，当天所有访客看到同一篇；次日自动刷新
import { getStore } from "@netlify/blobs";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Content-Type": "application/json",
};

const TOPICS = [
  "多囊患者的日常饮食建议",
  "适合多囊的居家运动",
  "多囊与情绪、压力管理",
  "多囊患者的睡眠调理",
  "多囊体重管理的常见误区",
  "多囊与皮肤、痤疮护理",
];

export const handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: CORS, body: "" };
  }

  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const store = getStore("sheyu");

  try {
    // 读缓存
    const raw = await store.get("daily-article");
    const cached = raw ? JSON.parse(raw) : null;
    if (cached && cached.date === today) {
      return { statusCode: 200, headers: CORS, body: JSON.stringify(cached) };
    }

    const key = process.env.DEEPSEEK_API_KEY;
    if (!key) {
      return {
        statusCode: 200, headers: CORS,
        body: JSON.stringify({ date: today, ok: false, title: "今日科普", content: "服务端未配置 AI，暂无每日科普。" }),
      };
    }

    // 按天轮换一个安全主题，避免每天都写重样的
    const dayIndex = Math.floor(Date.now() / 86400000);
    const topic = TOPICS[dayIndex % TOPICS.length];

    const resp = await fetch("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
      body: JSON.stringify({
        model: "deepseek-chat",
        messages: [
          { role: "system", content: "你是「她愈」女性健康平台的内容作者。请写一篇简短、科学、温和的 PCOS 健康科普。要求：不做诊断、不开药方；结尾加一句「仅供健康科普参考，不替代医师面诊」。用中文。" },
          { role: "user", content: "今天的主题是：" + topic + "。请输出：第一行是标题（以 # 开头），后面是 3 段正文，每段 2-3 句话。" },
        ],
        temperature: 0.8,
        stream: false,
      }),
    });

    const j = await resp.json();
    const text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "";
    const lines = text.split("\n").map((s) => s.trim()).filter(Boolean);
    const title = (lines[0] || "今日健康科普").replace(/^#+\s*/, "");
    const content = lines.slice(1).join("\n");

    const data = { date: today, ok: true, title, content, topic };
    await store.set("daily-article", JSON.stringify(data));
    return { statusCode: 200, headers: CORS, body: JSON.stringify(data) };
  } catch (e) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ ok: false, error: e.message }) };
  }
};
