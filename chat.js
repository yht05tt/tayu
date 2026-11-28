// netlify/functions/chat.js
// 「她愈」AI 问答后端中转：隐藏 DEEPSEEK_API_KEY，转发请求给 DeepSeek
exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json',
  };

  // 预检请求
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: '仅支持 POST' }) };
  }

  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: '服务端未配置 DEEPSEEK_API_KEY 环境变量' }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch (e) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: '请求体不是合法 JSON' }) };
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: '缺少 messages' }) };
  }

  // 模型：deepseek-chat 为稳定别名；如报模型错误，可改为 deepseek-flash 或 deepseek-v4-pro
  const model = body.model || 'deepseek-chat';

  try {
    const resp = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key,
      },
      body: JSON.stringify({
        model: model,
        messages: messages,
        temperature: 0.6,
        stream: false,
      }),
    });

    const data = await resp.json();
    if (!resp.ok) {
      const msg = (data && data.error && data.error.message) || ('DeepSeek 请求失败，状态码 ' + resp.status);
      return { statusCode: resp.status, headers, body: JSON.stringify({ error: msg }) };
    }

    const answer = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    return { statusCode: 200, headers, body: JSON.stringify({ answer: answer || '' }) };
  } catch (e) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: e.message || '网络错误' }) };
  }
};
