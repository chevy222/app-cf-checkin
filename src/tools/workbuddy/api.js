import { expiresAtOf, subjectOf } from "../../core/jwt.js";
import { truncate } from "../../core/text.js";

// WorkBuddy 请求层。
//
// 与另外两家没有任何共用代码（硬规则一），并且**只允许一个出口域名**：
// 个人版没有企业头，也没有 per-account endpoint —— 不要加 X-Enterprise-Id / X-Tenant-Id /
// X-Domain 与 endpoint 覆盖。登录用的 www.workbuddy.cn 只出现在线下脚本里。
//
// 这一家的签到"今天算不算过了"完全由服务端判定（today_checked_in / 10001 / 空 body），
// 所以这里的逻辑日只用于内核的上闩与幂等键。
const HOST = "copilot.tencent.com";
const STATUS = "/v2/billing/meter/checkin-activity-status";
const CHECKIN = "/v2/billing/meter/daily-checkin";
const REFRESH = "/v2/plugin/auth/token/refresh";
const GROWTH = "/v2/activity/growth";

const TRAVEL_STATUS = `${GROWTH}/buddy/travel/status`;
const TRAVEL_CLAIM = `${GROWTH}/buddy/travel/claim`;
const TRAVEL_CONFIG = `${GROWTH}/buddy/travel/config`;
const TRAVEL_DEPART = `${GROWTH}/buddy/travel/depart`;
const LOTTERY_CHANCES = `${GROWTH}/lottery/chances`;
const LOTTERY_DRAW = `${GROWTH}/lottery/draw`;
const QUOTA = `${GROWTH}/buddy/quota`;
const OPEN = `${GROWTH}/buddy/open`;
const TASKS = `${GROWTH}/tasks`;
// /v2 前缀按**接口族**分，不是按读/写分（2026-10-02 从前端 API 模块逐条对拍出来的）：
// 带 /v2 的只有 profile / subscribe-task/status / tasks / badges 这四个；
// energy、streak、buddy/*、lottery/*、redeem、heatmap 以及 tasks/accept、
// tasks/{code}/claim 都不带 —— 所以上面把 GROWTH 一律套成 /v2 是**多了一个前缀**。
// 代码暂不动：平台跑在 copilot.tencent.com，两种前缀都能返回数据（实测过），
// 换前缀得先在真实账号上验一遍；先把结论记对，免得后人照着错的那句推。
const TASK_ACCEPT = "/activity/growth/tasks/accept";
const STREAK = `${GROWTH}/streak`;
const REDEEM = `${GROWTH}/redeem`;

const REDEEM_TIERS = [{ tier: "7d", days: 7 }, { tier: "14d", days: 14 }, { tier: "28d", days: 28 }];

// 票据解包。只认**明文** JWT：
//   - 纯字符串（旧版客户端直接存的明文 JWT）
//   - {"accessToken":"..."} / {"token":"..."} 这种明文包装
// 新版桌面端存的是 {"$wbEncrypted":1,"envelope":"<密文>"}，envelope 是加密内容，
// 解出来也不是可用的 JWT —— 遇到这种格式直接返回空串，由调用方报"需要旧版客户端取明文票"。
function unwrapToken(raw) {
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text.startsWith("{")) return text;
    try {
      return unwrapToken(JSON.parse(text));
    } catch {
      return text;
    }
  }
  if (raw && typeof raw === "object") {
    if (raw["$wbEncrypted"] === 1) return "";   // 加密格式，不能用
    if (typeof raw.accessToken === "string") return raw.accessToken.trim();
    if (typeof raw.token === "string") return raw.token.trim();
  }
  return "";
}

// 凭据是不是新版桌面端的加密格式。判据只认**键名本身**（带引号），
// 所以 `{ "$wbEncrypted": 1 }`、`{\n  "$wbEncrypted": 1, …}` 这些粘贴变体都能命中，
// 冒号后的空格与换行都不影响。
export function isEncrypted(raw) {
  if (raw && typeof raw === "object") return raw["$wbEncrypted"] === 1;
  return typeof raw === "string" && raw.includes('"$wbEncrypted"');
}

const timeoutMs = (config) => {
  const raw = Number(config.timeoutMs);
  return Number.isFinite(raw) && raw > 0 ? raw : 30000;
};

// 这一家的字段有相当一部分是"顶层没有就往几个包装对象里钻"，
// 上游在不同接口上混着用，所以取值必须走同一个 dig。
export function dig(node, key, depth = 0) {
  if (!node || typeof node !== "object" || depth > 4) return null;
  // 命中了但值是 null/undefined 时**继续往包装层里钻**，不立刻返回。
  // 这不是可有可无的整洁癖：上游在不同接口版本里会把同一个字段在顶层置 null、
  // 真正的值放进 data/result 里。命中即返回会让 {state:null, data:{state:"arrived"}}
  // 读出 null，travel 于是走不进"到站领奖"分支，一次能白拿的到站礼物就无声无息地过期了。
  if (Object.prototype.hasOwnProperty.call(node, key) && node[key] !== null && node[key] !== undefined) return node[key];
  for (const wrap of ["data", "result", "resp", "response"]) {
    if (node[wrap] && typeof node[wrap] === "object") {
      const found = dig(node[wrap], key, depth + 1);
      if (found !== null && found !== undefined) return found;
    }
  }
  return null;
}

export function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

// 积分取值：依次探测多个位置，取第一个非 0 的数字。存在理由是
// **上游在不同接口版本把积分挂在不同字段上**。
// 收窄成单路径的后果不是报错，是静默报 +0：能量扣了、界面显示成功、积分对不上。
//
// 判据必须是 `if (n)` 而不是 `if (n !== null)`：0 是合法的"这项没给"，
// 遇到 0 要继续试下一项。`??` 链在这里也做不到这件事 —— ?? 只挡 null/undefined，0 会直接短路。
export function firstCredit(body, item) {
  for (const [obj, key] of [
    [body, "credit_amount"], [body, "credit_granted"], [body, "reward_credit"],
    [item, "credit"], [item && item.instance, "credit"], [item && item.template, "credit"],
  ]) {
    const n = num(dig(obj, key));
    if (n) return n;
  }
  return 0;
}

// 抽奖的到账金额。**不能用 firstCredit**：那个列表是**盲盒**的形状
// （body 的 credit_amount / credit_granted / reward_credit + item/instance/template 三层的 credit），
// 少了 draw 响应里的 plain `credit` —— 而旧脚本（workbuddy-cf-checkin/worker.js:635）对
// 抽奖读的就是 `credit_amount` / `credit` / `reward_credit`，并注明
// "不同接口版本把积分挂在 credit_amount / credit / reward_credit 等不同字段上，只能逐个试"。
// 逐项取第一个非 0：某项给 0 / 非数字就继续试下一项。
export function drawCredit(payload) {
  for (const key of ["credit_amount", "credit", "reward_credit"]) {
    const n = num(dig(payload, key));
    if (n) return n;
  }
  return 0;
}

// 盲盒开出来的是什么：`instance` / `template` 两层的 name + rarity
// （旧脚本 worker.js:665 就是这么报的：`(instance.name || template.name)` +
// `"(" + (instance.rarity || template.rarity) + ")"`）。
// 报出来很值：这个接口每开一次真扣 10 点能量，日志只写「+3」时看不出这 10 点花得值不值。
export function blindboxItemLabel(item) {
  const instance = (item && item.instance) || {};
  const template = (item && item.template) || {};
  const name = instance.name ?? template.name;
  if (typeof name !== "string" || !name.trim()) return "";
  const rarity = instance.rarity ?? template.rarity;
  return rarity ? `${name.trim()}(${rarity})` : name.trim();
}

// 抽奖结果里**有前端佐证**的字段只有 `prize_code` / `prize_name` / `reward_id` ——
// 前端的结果弹窗读 `prize_name`，而它的描述是**写死的**「积分已发放，将在几分钟内到账」：
// 金额本来就异步到账，响应里可能根本没有。所以"拿不到金额"不是异常，
// 调用方据此如实报奖名，而不是拿 +0 冒充"没中奖"（0 是"确实没领到"，两者不是一回事）。
// `name` 是旧脚本的兜底（`prize_name || name`），一并保留。
export function prizeNameOf(payload) {
  const raw = dig(payload, "prize_name") ?? dig(payload, "name");
  return typeof raw === "string" && raw.trim() ? raw.trim() : "";
}

// code 归一：没给才是 null，给了就按数字比。
// 两处不能写 `body.code || 0`（空 body 会被当成 0 = 成功），
// 也不能在 `=== 0` 之外再加字符串宽松比较（那会把错误响应读成成功）。
export const codeOf = (body) => (body && body.code !== undefined && body.code !== null ? num(body.code) : null);

// 一次真实请求。method 与 body 的形状严格照上游要求：
// 签到两个接口是"POST 但没有请求体"，而 Content-Type 仍然要带 —— 少这个头上游不认。
async function call(ctx, path, { method = "POST", body, auth = true, extraHeaders } = {}) {
  const cred = ctx.account.cred;
  const headers = { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "WorkBuddy" };
  if (auth) {
    const token = unwrapToken(cred.accessToken);
    if (!token) {
      throw new Error(isEncrypted(cred.accessToken)
        ? "Access Token 是新版桌面端的加密格式（$wbEncrypted），本平台解不开；请用旧版客户端重新取值粘贴"
        : "Access Token 解不出可用内容（既不是明文 JWT，也不是可识别的包装格式），重新取值粘贴");
    }
    headers.Authorization = `Bearer ${token}`;
    headers["X-User-Id"] = String(ctx.account.uid);
  }
  Object.assign(headers, extraHeaders || {});
  const response = await ctx.fetch(`https://${HOST}${path}`, {
    method,
    headers,
    // 只有显式给了 body 才发体。JSON.stringify({}) 会发出字面 {}，两者对上游是不同的请求
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs(ctx.config)),
  });
  const text = await response.text();
  let payload = null;
  let malformed = false;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      malformed = true;
    }
  }
  return { status: response.status, payload, text, malformed };
}

export const isAuthFail = (result) => result.status === 401 || result.status === 403;

// 续期。它**消耗一次性的 refresh_token 并换回新的一对**，所以拿到就当场交回内核落盘。
async function refresh(ctx) {
  const stored = ctx.account.cred.refreshToken;
  const raw = unwrapToken(stored);
  if (!raw) {
    // 空的原因要分清：加密格式与"根本没填"要给出不同的指引 ——
    // 两者都归到"没有可用的 Refresh Token"的话，存着加密票的账号会被引去检查
    // refresh token 那一栏，而真正的原因是整个凭据都是新版加密格式。
    if (isEncrypted(stored)) {
      return { error: "Refresh Token 是新版桌面端的加密格式（$wbEncrypted），本平台解不开；请用旧版客户端重新取值粘贴", authFailed: true };
    }
    return { error: "没有可用的 Refresh Token", authFailed: true };
  }
  let result;
  try {
    result = await call(ctx, REFRESH, {
      auth: false,
      extraHeaders: { "X-Refresh-Token": raw, "X-Auth-Refresh-Source": "plugin" },
      body: {},
    });
  } catch (error) {
    return {
      error: `续期请求失败：${truncate(String((error && error.message) || error), 80)}`,
      authFailed: false, transient: true,
    };
  }
  const token = dig(result.payload, "access_token") ?? dig(result.payload, "accessToken");
  if (result.status >= 400 || !token) {
    const payload = result.payload && typeof result.payload === "object" ? result.payload : {};
    const rawErr = payload.error ?? payload.code ?? payload.err_code ?? payload.errcode ?? "";
    const rawMsg = payload.error_description ?? payload.msg ?? payload.message ?? "";
    const detail = [rawErr, rawMsg].map((v) => (typeof v === "string" ? v.trim() : String(v ?? "").trim()))
      .filter(Boolean).join(" · ");
    // 400/401/403（或 OAuth 终态错误码）是明确的凭据被拒，重试不会变好；
    // 408/429/5xx 才是瞬时故障。续期失败时若旧票已过期，必须让这一步变成
    // login_required，而不是普通 error —— 否则 runner 不会停，六个步骤会各试一遍。
    const authFailed = isAuthFail(result) || result.status === 400
      || /invalid_grant|invalid_refresh|invalid_token|expired|revoked/i.test(detail);
    return {
      error: `续期失败（HTTP ${result.status}${detail ? ` · ${truncate(detail, 80)}` : ""}）${authFailed ? "，需要重新登录取凭据" : ""}`,
      authFailed,
      transient: !authFailed,
      rateLimited: result.status === 429,
    };
  }
  // 上游给的是字符串；万一给了对象，String(token) 会得到字面量 "[object Object]"，
  // 而它会被当票发出去 —— 那是一次注定 401 的续期，还白烧一张一次性 refresh_token。
  // 所以这里只认真字符串，取不到就当续期失败（与 !token 同一处置）。
  const accessToken = typeof token === "string" ? token.trim() : "";
  const refreshToken = dig(result.payload, "refresh_token") ?? dig(result.payload, "refreshToken");
  if (!accessToken) {
    return { error: `续期失败（HTTP ${result.status}）：响应里的 access_token 不是字符串`, authFailed: false, transient: true };
  }
  const rotated = {
    accessToken,
    // refresh_token 缺失或类型不对时沿用旧串：它是这次请求的入参，下游还要用它换下一轮
    refreshToken: typeof refreshToken === "string" && refreshToken.trim() ? refreshToken.trim() : raw,
    expiresAt: String(num(dig(result.payload, "expires_in"))
      ? ctx.now + num(dig(result.payload, "expires_in"))
      // 上游没给 expires_in 时从新票的 exp 读，再兜一个 7 天
      : (expiresAtOf(accessToken) || ctx.now + 7 * 86400)),
  };
  Object.assign(ctx.account.cred, rotated);
  return { rotated };
}

// 每次动手之前先确认这把票还能用。判据只看 exp —— 不要加"距上次续期超 N 天"这类
// 触发条件：凭据真相只有一处，多一个条件就多一次白烧的续期。
export async function ensureAuth(ctx) {
  // 同一轮里已经确认续期失败（且旧票已过期）时，后续步骤直接复用同一结果，
  // 不再每个步骤各打一次续期接口 —— 六步就是六倍请求，限频时会更糟。
  if (ctx.renewFailure) return ctx.renewFailure;
  const expiresAt = num(ctx.account.cred.expiresAt) || 0;
  const ahead = num(ctx.config.refreshAheadSec) || 7 * 86400;
  // ahead 那句"还剩 7 天就别动"默认了这家发的是长票。上游一旦改发短票（比如 1 小时），
  // 这个条件恒成立，于是 6 个步骤的 guard 各换一次票：一轮烧掉 6 张一次性 refresh_token，
  // 多出来的 5 次请求也没算进任何一步的 cost —— 整轮 used 会越过自限的 50，
  // 而那已是平台硬顶、没有余量，
  // 连带把已经跑完的账号的日志与进度一起丢。本轮换过一次之后，只有真过期才允许再换。
  if (ctx.renewAttempted && expiresAt > ctx.now) return {};
  if (expiresAt - ctx.now > ahead) return {};
  ctx.renewAttempted = true;
  const done = await refresh(ctx);
  if (done.error && expiresAt <= ctx.now) {
    ctx.renewFailure = {
      error: done.error,
      authFailed: !!done.authFailed,
      transient: !done.authFailed,
      rateLimited: !!done.rateLimited,
    };
    return ctx.renewFailure;
  }
  return done.error ? { warn: done.error } : { rotated: done.rotated };
}

export const readStatus = (ctx) => call(ctx, STATUS);
export const submitCheckin = (ctx) => call(ctx, CHECKIN);
export const readStreak = (ctx) => call(ctx, STREAK, { method: "GET", body: undefined });
export const readChances = (ctx) => call(ctx, LOTTERY_CHANCES, { method: "GET", body: undefined });
export const readQuota = (ctx) => call(ctx, QUOTA, { method: "GET", body: undefined });
export const readTasks = (ctx) => call(ctx, TASKS, { method: "GET", body: undefined });
export const readTravelStatus = (ctx) => call(ctx, TRAVEL_STATUS, { method: "GET", body: undefined });
export const readTravelConfig = (ctx) => call(ctx, TRAVEL_CONFIG, { method: "GET", body: undefined });

// 幂等键：这一家的 lottery/draw 与 redeem 都收 client_token 作防重放。
// 必须确定性派生，不能现取随机值 —— 否则"一轮被掐死、下一轮重跑"会**再花掉一次
// 抽奖机会**，而机会只会减少不会回来。按 (账号, 逻辑日, 序号) 派生后，
// 同一轮重放发的是同一个键，上游自己就把重复请求判成重放。
// 这是把它的防重放字段拿来当我们的幂等键用。
// 幂等键：**每次调用现生成一个新的**，形如 `draw-<uuid>`。
// 上游要的是"客户端生成的唯一串"—— 前端的 `M("draw")` 就是 `draw-${crypto.randomUUID()}`，
// 每点一次抽奖换一个，本项目照办。
//
// ⚠️ **不能**按 `(账号, 逻辑日, 序号)` 这类可重复的派生键：序号每轮都从 0 重新开始，
// 于是第二轮的第一次抽奖会复用第一轮的 token —— 上游按 token 去重就把它当成重放，
// 机会没被消耗、余额不降，而我们报"抽了"，下一轮继续撞同一个 token，
// **直到当天结束都在反复打上游**。
// "重跑会不会重复消耗"这个顾虑不成立：上游的 `balance` 是权威（上一轮真抽掉的次数
// 已经扣过了），而 `call()` 从不重试同一发请求。
export function idemKey(scope) {
  const uuid = typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${scope}-${uuid}`;
}

export const drawOnce = (ctx) => call(ctx, LOTTERY_DRAW, { body: { client_token: idemKey("draw") } });

export async function openBlindbox(ctx) {
  // 这个接口**没有任何幂等字段**：每调一次服务端就扣 10 点能量。
  // 所以一轮的调用次数由我们上界卡住（见 index.js），并且它必须是可安全中断的一步 ——
  // 重放最坏的后果是少一次能量，不会烧掉别的东西。
  return call(ctx, OPEN, { body: { count: 1 } });
}

// 到站礼物的领取不需要参数：服务端按当前账号的行程记录自己找。
// 多传 record_id 属于自作多情：上游没报错不代表它认这个字段。
// 领奖**要带一个空的 JSON 体**（`{}`）：前端的 axios `e.post(url, {})` 就是发 `{}`，
// 而不是"没有体"（只有一个空表单体是抓包工具常有的显示歧义）。
// 我们的 call() 只有显式给 body 才会发体，所以这里必须显式给 {}。
export const claimTravel = (ctx) => call(ctx, TRAVEL_CLAIM, { body: {} });
export const departTravel = (ctx, locationId) => call(ctx, TRAVEL_DEPART, { body: { location_id: locationId } });

// depart 被拒时上游给的是**消息文本**而不是业务码，所以只能按短语判 ——
// 这不是我们猜的：前端的 depart 分支就是匹配这几条英文短语给用户提示的，属既有契约。
// 翻成四种处置：
//   limit     —— 429 或 "daily limit"：今日趟数已用尽，正常无事，按"活动未开"收工
//   traveling —— "already traveling"：**幂等应答**，说明这一趟已经在走了，不是失败
//   location  —— "location not available"：这个地点用不了，换下一个就好
//   unknown   —— 判不出来就原样带出来，不吞掉上游的话
export function classifyDepartFailure(depart) {
  const raw = (depart.payload && (depart.payload.msg ?? depart.payload.message)) ?? depart.text ?? "";
  const msg = String(raw);
  if (depart.status === 429 || /daily limit/i.test(msg)) return { kind: "limit" };
  if (/already traveling/i.test(msg)) return { kind: "traveling" };
  if (/location not available/i.test(msg)) return { kind: "location" };
  return { kind: "unknown", message: `HTTP ${depart.status}${msg ? ` ${truncate(msg, 100)}` : ""}` };
}
// 接领是**批量**接口：体是数组不是单值。发单数会被上游判成非法请求（400 invalid request）。
export const acceptTasks = (ctx, taskCodes) => call(ctx, TASK_ACCEPT, { body: { task_codes: taskCodes } });

// 批量接领的逐项结果。
//
// 判据是**三态**，不是"成功/失败"两态：
//   ok=true      逐项明确说成功（status / result 为 "ok"，或 code 为 0）
//   ok=false     逐项明确说失败（认得出形状，但不是成功值）
//   known=false  **认不出形状** —— 这既不是成功也不是失败，调用方必须说"无法判定"，
//                绝不能当成失败。原来的写法 `.filter((row) => !row.ok)` 把后两种混成一种，
//                于是 2026-10-02 的日志里出现了
//                「接领部分失败：wb_wechat_oa_subscribe_task 未登记」——
//                把一个**认不出来**的形状报成了"上游没登记"。
// 另外 `code` 用 num() 比而不是 `=== 0`：上游完全可能给字符串 "0"，严格相等会把
// 一个成功值判成失败。
//
// 返回数组；整个 results 缺失时返回 null，调用方据此走"回读确认"而不是逐项判定。
export function acceptResults(payload) {
  const rows = dig(payload, "results");
  if (!Array.isArray(rows)) return null;
  return rows.map((row) => {
    const taskCode = typeof row?.task_code === "string" ? row.task_code : String(row?.code ?? "");
    const flag = row?.status ?? row?.result;   // 已知的两种形状
    // ⚠️ 必须先挡 null：`dig` 取不到字段时返回 null，而 `Number(null) === 0` ——
    // 直接 `num(dig(row,"code"))` 会让"这一行根本没给 code"变成"code = 0 = 成功"。
    // 这正是 codeOf() 里那句 `body.code !== null && ...` 存在的原因。
    const rawCode = dig(row, "code");
    const code = rawCode === null || rawCode === undefined ? null : num(rawCode);
    const ok = flag === "ok" || code === 0;
    const known = ok || (flag !== undefined && flag !== null) || code !== null;
    return { code: taskCode, ok, known, message: String(row?.message ?? row?.msg ?? "") };
  });
}
// 上游拒绝接领时会点明缺哪个前置："prerequisite not met: first_buddy (no buddy instance)"。
// 把它翻成一句能照着做的话 —— 只有 task_code 的原文对使用者没有行动价值。
// 刻意**不自动补前置**：领养 Buddy 是一整条业务链路（真实业务调用），不是加一行就能补上的，
// 而误接领/误操作上游状态的代价比"日志里说清要做什么"大得多。
const PREREQ_CN = {
  first_buddy: "需要先领养第一只 Buddy（在成长中心首页领养），领完这项任务才能接领",
};
export function prerequisiteHint(text) {
  const raw = String(text ?? "");
  const hit = raw.match(/prerequisite not met:\s*([A-Za-z0-9_.\-]+)/i);
  if (!hit) return null;
  const key = hit[1];
  return PREREQ_CN[key] || `上游说缺前置：${key}（本平台暂不认识这项，先去成长中心页面手动确认）`;
}

// 领奖是另一个端点，路径里带 task_code。**不带任何请求体** —— 页面实测抓包是 body: null，
// 传空对象会序列化成 "{}"，与实测形状不符。
// 响应里积分与能量叫 credit / energy，不叫 *_granted。
export const claimTask = (ctx, taskCode) => call(ctx, `/activity/growth/tasks/${encodeURIComponent(taskCode)}/claim`, { method: "POST", body: undefined });
export const redeemTier = (ctx, tier) => call(ctx, REDEEM, { body: { tier, client_token: idemKey("redeem") } });

// 签到的判定方言，分两段。顺序不能变：401/403 必须排在"空 body 算已领"之前，
// 否则登录失效会被读成"今天已经签过了"并返回成功码。
// 拆成两个函数而不是在一个函数里重复判一遍"要不要领"：两处条件一定会漂移。
// 签到状态里那几个"补充数字"：今日到账 / 连签奖励日 / 连签天数 / 累计积分。
// 字段都在**同一份状态响应**里（旧脚本 worker.js:525-543 的 pickStatus / alreadyReport
// 读的就是它们），多报几个不多花一次请求，而它们正是"这号到底签成什么样"的依据。
export function streakFacts(payload, { withToday = false } = {}) {
  const out = [];
  if (withToday) {
    const today = num(dig(payload, "today_credit") ?? dig(payload, "daily_credit"));
    if (today !== null) out.push(`今日 +${today}`);
  }
  if (dig(payload, "is_streak_day") === true) out.push("今天是连签奖励日");
  const streak = num(dig(payload, "streak_days"));
  if (streak !== null) out.push(`连签 ${streak} 天`);
  const total = num(dig(payload, "total_credits"));
  if (total !== null) out.push(`累计 ${total} 积分`);
  return out;
}

export function judgeStatus(result) {
  if (isAuthFail(result)) return { verdict: "login_required", message: `签到状态被拒（HTTP ${result.status}）` };
  if (result.status === 429) return { verdict: "rate_limited", message: "签到状态查询被限频（HTTP 429）" };
  if (result.status >= 400) return { verdict: "error", message: `签到状态查询失败：HTTP ${result.status}` };
  if (dig(result.payload, "active") === false) {
    const name = dig(result.payload, "activity_name");
    return { verdict: "inactive", message: `签到活动未开启${typeof name === "string" && name.trim() ? `（${name.trim()}）` : ""}` };
  }
  if (dig(result.payload, "today_checked_in") === true) {
    return {
      verdict: "already",
      message: ["今日已签到", ...streakFacts(result.payload, { withToday: true })].join("，"),
      credits: 0,
      streak: num(dig(result.payload, "streak_days")),
    };
  }
  return { verdict: "claimable" };
}

export function judgeClaim(result) {
  if (isAuthFail(result)) return { status: "login_required", message: `领取被拒（HTTP ${result.status}）`, credits: 0 };
  if (result.status === 429) return { status: "rate_limited", message: "签到领取被限频（HTTP 429）", credits: 0 };
  const body = result.payload;
  const code = codeOf(body);
  const msg = String((body && (body.msg ?? body.message)) ?? "");
  // 空 body / 10001 / 含"已签"都算今天已领：上游把 daily-checkin 设计成幂等的，
  // 所以"重放"与"已领"在服务端是同一件事
  const already = body === null || code === 10001 || msg.includes("已签");
  if (already && result.status >= 400 && code === null) {
    return { status: "error", message: `领取失败：HTTP ${result.status} ${msg}`.trim(), credits: 0 };
  }
  if (already) return { status: "already", message: msg || "今日已签到（服务端判定已领）", credits: 0 };

  const credit = num(dig(body, "credit"));
  if (credit !== null) return { status: "claimed", message: msg || "签到成功", credits: credit };
  if (code !== null && code !== 0) return { status: "error", message: msg || `签到返回 code=${code}`, credits: 0 };
  return {
    status: "error",
    message: `签到响应里没有 credit 字段${result.malformed ? "（响应不是 JSON）" : ""}，已按失败处理`,
    credits: 0,
  };
}

// 录入时解 uid：个人版的 uid 就是 access token 的 sub。
// 不要让用户手填 —— 填的和票对不上时，X-User-Id 与 Authorization 不同源，
// 表现是稳定的 403。
export function uidFromToken(values) {
  const raw = values.accessToken;
  const text = unwrapToken(raw);
  if (!text) {
    if (isEncrypted(raw)) {
      throw new Error("这是新版桌面端的加密票据（$wbEncrypted），本平台只认旧版客户端的明文 JWT，请用旧版客户端重新取值粘贴");
    }
    throw new Error("先把 Access Token 粘进来");
  }
  // subjectOf 收的是 JWT 原文（内部再解载荷），不是载荷对象
  const uid = subjectOf(text);
  if (!uid) {
    throw new Error("这张 Access Token 解不出账号标识（sub）：要么不是标准 JWT，要么是新版桌面端的加密格式（需要用旧版客户端获取明文 JWT），请重新取值粘贴");
  }
  return { uid, cred: { expiresAt: String(expiresAtOf(text) || 0) } };
}

export const workbuddyHosts = [HOST];
export const workbuddyRedeemTiers = REDEEM_TIERS;
