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

// ---------- 阿里云号码认证「短信认证」（RPC 签名，无第三方依赖） ----------
function percentEncode(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

async function aliyunPvsCall(action, bizParams) {
  const accessKeyId = process.env.ALIYUN_ACCESS_KEY_ID;
  const accessKeySecret = process.env.ALIYUN_ACCESS_KEY_SECRET;
  if (!accessKeyId || !accessKeySecret) return { Code: "ConfigError", Message: "短信服务未配置（缺少 AccessKey）" };
  const params = {
    AccessKeyId: accessKeyId,
    Action: action,
    Format: "JSON",
    RegionId: "cn-hangzhou",
    SignatureMethod: "HMAC-SHA1",
    SignatureNonce: crypto.randomUUID(),
    SignatureVersion: "1.0",
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    Version: "2017-05-25",
    ...bizParams,
  };
  const keys = Object.keys(params).sort();
  const canonical = keys.map((k) => percentEncode(k) + "=" + percentEncode(params[k])).join("&");
  const stringToSign = "GET&%2F&" + percentEncode(canonical);
  const sig = crypto.createHmac("sha1", accessKeySecret + "&").update(stringToSign).digest("base64");
  const url = "https://dypnsapi.aliyuncs.com/?Signature=" + percentEncode(sig) + "&" + canonical;
  const resp = await fetch(url);
  try { return await resp.json(); } catch (e) { return { Code: "ParseError", Message: String(e) }; }
}

async function sendPvsCode(phone) {
  const signName = process.env.ALIYUN_PNVS_SIGN_NAME || process.env.ALIYUN_SMS_SIGN_NAME;
  const templateCode = process.env.ALIYUN_PNVS_TEMPLATE_CODE || process.env.ALIYUN_SMS_TEMPLATE_CODE;
  if (!signName || !templateCode) return { ok: false, error: "短信服务未配置（缺少签名/模板）" };
  const j = await aliyunPvsCall("SendSmsVerifyCode", {
    PhoneNumber: phone,
    SignName: signName,
    TemplateCode: templateCode,
    CountryCode: "86",
    ValidTime: "300",
    CodeLength: "6",
  });
  if (j && j.Code === "OK") return { ok: true };
  return { ok: false, error: (j && (j.Message || j.Code)) || "发送失败" };
}

async function checkPvsCode(phone, code) {
  const j = await aliyunPvsCall("CheckSmsVerifyCode", {
    PhoneNumber: phone,
    VerifyCode: code,
    CountryCode: "cn",
    CaseAuthPolicy: "0",
  });
  if (j && j.Code === "OK" && j.Model && j.Model.VerifyResult === "PASS") return { ok: true };
  return { ok: false, error: (j && (j.Message || j.Code)) || "验证码错误" };
}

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
      const phone = String(body.phone || "").trim();
      const role = body.role === "doctor" ? "doctor" : "patient";
      const password = String(body.password || "");
      const name = String(body.name || "").trim() || (role === "doctor" ? "医生" + phone.slice(-4) : "用户" + phone.slice(-4));
      if (!/^1[3-9]\d{9}$/.test(phone)) return fail("手机号格式不正确");
      if (!password) return fail("请填写密码");
      const users = await read("users");
      if (users.some((u) => u.phone === phone)) return fail("该手机号已注册，请直接登录");
      const user = { id: uid(), phone, name, role, pw: hash(password), inviteCode: role === "doctor" ? invite() : null, createdAt: Date.now() };
      users.push(user);
      await write("users", users);
      return ok({ user: { id: user.id, name: user.name, role: user.role, inviteCode: user.inviteCode, phone: user.phone } });
    }

    // 登录
    if (action === "login") {
      const phone = String(body.phone || "").trim();
      const password = String(body.password || "");
      const users = await read("users");
      const u = users.find((x) => x.phone === phone);
      if (!u || u.pw !== hash(password)) return fail("手机号或密码错误");
      return ok({ user: { id: u.id, name: u.name, role: u.role, inviteCode: u.inviteCode, phone: u.phone } });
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

    // ---------- 绑定手机号 ----------
    if (action === "bindPhone") {
      const userId = String(body.userId || "");
      const phone = String(body.phone || "").trim();
      if (!userId || !phone) return fail("参数不完整");
      if (!/^1[3-9]\d{9}$/.test(phone)) return fail("手机号格式不正确");
      const users = await read("users");
      const u = users.find((x) => x.id === userId);
      if (!u) return fail("用户不存在");
      u.phone = phone;
      await write("users", users);
      return ok({ phone });
    }

    // ---------- 发送短信验证码（号码认证服务） ----------
    if (action === "sendSmsCode") {
      const phone = String(body.phone || "").trim();
      if (!/^1[3-9]\d{9}$/.test(phone)) return fail("手机号格式不正确");
      const sent = await sendPvsCode(phone);
      if (!sent.ok) return fail(sent.error);
      return ok({ sent: true });
    }

    // ---------- 验证码登录 / 注册（号码认证服务） ----------
    if (action === "smsLogin") {
      const phone = String(body.phone || "").trim();
      const code = String(body.code || "").trim();
      if (!/^1[3-9]\d{9}$/.test(phone)) return fail("手机号格式不正确");
      if (!code) return fail("请输入验证码");
      const checked = await checkPvsCode(phone, code);
      if (!checked.ok) return fail("验证码错误或已过期");
      const users = await read("users");
      let u = users.find((x) => x.phone === phone);
      if (!u) {
        u = { id: uid(), name: "用户" + phone.slice(-4), phone, role: "patient", pw: null, inviteCode: null, createdAt: Date.now() };
        users.push(u);
        await write("users", users);
      }
      return ok({ user: { id: u.id, name: u.name, role: u.role, inviteCode: u.inviteCode, phone: u.phone } });
    }

    // ---------- 修改个人信息（姓名） ----------
    if (action === "updateProfile") {
      const userId = String(body.userId || "");
      const name = String(body.name || "").trim();
      if (!userId || !name) return fail("参数不完整");
      if (name.length > 20) return fail("姓名不能超过 20 个字");
      const users = await read("users");
      const u = users.find((x) => x.id === userId);
      if (!u) return fail("用户不存在");
      u.name = name;
      await write("users", users);
      return ok({ name });
    }

    // ---------- 修改手机号（需验证密码） ----------
    if (action === "updatePhone") {
      const userId = String(body.userId || "");
      const phone = String(body.phone || "").trim();
      const password = String(body.password || "");
      if (!/^1[3-9]\d{9}$/.test(phone)) return fail("手机号格式不正确");
      const users = await read("users");
      const u = users.find((x) => x.id === userId);
      if (!u) return fail("用户不存在");
      if (u.pw !== hash(password)) return fail("密码错误");
      if (users.some((x) => x.phone === phone && x.id !== userId)) return fail("该手机号已被使用");
      u.phone = phone;
      await write("users", users);
      return ok({ phone });
    }

    // ---------- 修改密码 ----------
    if (action === "changePassword") {
      const userId = String(body.userId || "");
      const oldPassword = String(body.oldPassword || "");
      const newPassword = String(body.newPassword || "");
      if (newPassword.length < 6) return fail("新密码至少 6 位");
      const users = await read("users");
      const u = users.find((x) => x.id === userId);
      if (!u) return fail("用户不存在");
      if (u.pw !== hash(oldPassword)) return fail("当前密码错误");
      u.pw = hash(newPassword);
      await write("users", users);
      return ok({});
    }

    return fail("未知 action");
  } catch (e) {
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ ok: false, error: e.message }) };
  }
};
