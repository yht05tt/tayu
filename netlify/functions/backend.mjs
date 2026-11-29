// netlify/functions/backend.mjs
import { getStore } from "@netlify/blobs";
import crypto from "crypto";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const hash = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const uid = () => crypto.randomUUID();
const invite = () => crypto.randomBytes(3).toString("hex").toUpperCase();

export const handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return { statusCode: 200, headers: CORS, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers: CORS, body: JSON.stringify({ ok: false, error: "仅支持 POST" }) };

  const store = getStore({ name: "sheyu", siteID: process.env.SITE_ID || process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_BLOBS_TOKEN });
  const read = async (k) => { const r = await store.get(k); return r ? JSON.parse(r) : []; };
  const write = (k, v) => store.set(k, JSON.stringify(v));
  const ok = (data) => ({ statusCode: 200, headers: CORS, body: JSON.stringify({ ok: true, ...data }) });
  const fail = (msg) => ({ statusCode: 200, headers: CORS, body: JSON.stringify({ ok: false, error: msg }) });

  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch { return fail("请求体错误"); }

  const action = body.action;
  try {
    // 注册
    if (action === "register") {
      const name = String(body.name || "").trim();
      const role = body.role === "doctor" ? "doctor" : "patient";
      const password = String(body.password || "");
      if (!name || !password) return fail("请填写姓名和密码");
      const users = await read("users");
      if (users.some((u) => u.name === name)) return fail("该姓名已注册，请直接登录");
      const user = { id: uid(), name, role, pw: hash(password), inviteCode: role === "doctor" ? invite() : null, createdAt: Date.now() };
      users.push(user);
      await write("users", users);
      return ok({ user: { id: user.id, name: user.name, role: user.role, inviteCode: user.inviteCode } });
    }

    // 登录
    if (action === "login") {
      const name = String(body.name || "").trim();
      const password = String(body.password || "");
      const users = await read("users");
      const u = users.find((x) => x.name === name);
      if (!u || u.pw !== hash(password)) return fail("姓名或密码错误");
      return ok({ user: { id: u.id, name: u.name, role: u.role, inviteCode: u.inviteCode } });
    }

    // 绑定
    if (action === "bind") {
      const patientId = String(body.patientId || "");
      const code = String(body.inviteCode || "").trim().toUpperCase();
      if (!patientId || !code) return fail("请填写患者ID和邀请码");
      const users = await read("users");
      const doctor = users.find((u) => u.role === "doctor" && u.inviteCode === code);
      if (!doctor) return fail("邀请码无效");
      const bindings = await read("bindings");
      if (bindings.some((b) => b.patientId === patientId && b.doctorId === doctor.id)) return fail("已绑定过该医生");
      bindings.push({ patientId, doctorId: doctor.id, createdAt: Date.now() });
      await write("bindings", bindings);
      return ok({ doctorName: doctor.name });
    }

    // 保存用户完整数据
    if (action === "saveUserData") {
      const patientId = String(body.patientId || "");
      const data = body.data || {};
      if (!patientId) return fail("缺少患者ID");
      const userData = await read("userData");
      const idx = userData.findIndex((x) => x.patientId === patientId);
      if (idx >= 0) userData[idx].data = data;
      else userData.push({ patientId, data });
      await write("userData", userData);
      return ok({});
    }

    // 读取用户完整数据
    if (action === "getUserData") {
      const patientId = String(body.patientId || "");
      const userData = await read("userData");
      const item = userData.find((x) => x.patientId === patientId);
      return ok({ data: item ? item.data : {} });
    }

    // 医生查看自己的患者（权限核心）
    if (action === "getMyPatients") {
      const doctorId = String(body.doctorId || "");
      if (!doctorId) return fail("缺少医生ID");
      const users = await read("users");
      const bindings = await read("bindings");
      const userData = await read("userData");
      const myBindings = bindings.filter((b) => b.doctorId === doctorId);
      const patients = myBindings.map((b) => {
        const p = users.find((u) => u.id === b.patientId);
        const ud = userData.find((x) => x.patientId === b.patientId);
        return { patientId: b.patientId, name: p ? p.name : "未知患者", data: ud ? ud.data : {}, boundAt: b.createdAt };
      });
      return ok({ patients });
    }

    // ---------- 医生给患者建议（需已绑定） ----------
    if (action === "addAdvice") {
      const doctorId = String(body.doctorId || "");
      const patientId = String(body.patientId || "");
      const text = String(body.text || "").trim();
      if (!doctorId || !patientId || !text) return fail("参数不完整");
      const bindings = await read("bindings");
      if (!bindings.some((b) => b.doctorId === doctorId && b.patientId === patientId)) return fail("未绑定该患者");
      const users = await read("users");
      const doctor = users.find((u) => u.id === doctorId);
      const advices = await read("advices");
      advices.push({ id: uid(), doctorId, doctorName: doctor ? doctor.name : "医生", patientId, text, createdAt: Date.now() });
      await write("advices", advices);
      return ok({});
    }

    // ---------- 患者查看自己的建议 ----------
    if (action === "getAdvices") {
      const patientId = String(body.patientId || "");
      const advices = await read("advices");
      const list = advices.filter((a) => a.patientId === patientId).sort((a, b) => b.createdAt - a.createdAt);
      return ok({ advices: list });
    }

    // ---------- 医生移除患者（解除绑定） ----------
    if (action === "removePatient") {
      const doctorId = String(body.doctorId || "");
      const patientId = String(body.patientId || "");
      if (!doctorId || !patientId) return fail("参数不完整");
      let bindings = await read("bindings");
      const before = bindings.length;
      bindings = bindings.filter((b) => !(b.doctorId === doctorId && b.patientId === patientId));
      if (bindings.length === before) return fail("未找到绑定关系");
      await write("bindings", bindings);
      // 同时删除该医生给该患者的建议
      let advices = await read("advices");
      advices = advices.filter((a) => !(a.doctorId === doctorId && a.patientId === patientId));
      await write("advices", advices);
      return ok({});
    }

    // ---------- 患者检查自己的绑定状态 ----------
    if (action === "getMyDoctor") {
      const patientId = String(body.patientId || "");
      const bindings = await read("bindings");
      const b = bindings.find((x) => x.patientId === patientId);
      if (!b) return ok({ bound: false });
      const users = await read("users");
      const d = users.find((u) => u.id === b.doctorId);
      return ok({ bound: true, doctorName: d ? d.name : "医生" });
    }

    return fail("未知 action");
  } catch (e) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ ok: false, error: e.message }) };
  }
};
