// MiniMax Code 签到请求层。
//
// 鉴权只有 Bearer：Authorization: Bearer <mmoat_…>；没有设备头、签名或验证码。
// 所有出站都走 ctx.fetch（记账 + 域名白名单），工具层不直接调 fetch。
//
// 上游方言（逐条都有实测依据，改之前先看注释）：
//   · 业务码在 `base_resp.status_code`（不是 `code`），且 `invalid timezone_id`
//     也是 HTTP 200 —— 只看 HTTP 状态码会把业务错误当成功。
//   · `timezone_id` 是 query 参数且必填：签到按它结算「今天」，请求头无效。
//   · 今日已领判据是 `is_today && status === 3`；不能拿「没有可领」反推。
//   · `points` 是总数，`bonus_points` 是其中「额外」那一部分，**不得相加**
//     （面板写「签到得 800」+ 角标「额外 400」指的就是 800）。
//   · 领取幂等判据是 `claim_result`：1 = 本次领到，2 = 已领过（不是 HTTP 状态码）。
//   · access_token 不是 JWT（`mmoat_` 前缀、无点），到期时间只能由 `expires_in` 自算。
//   · 余额端点 `credit/details` 是**平铺**的（无 `data` 包裹），`remaining_amount` 是字符串。

const API_HOST = "agent.minimax.cn";
const ACCOUNT_HOST = "account.minimax.cn";
const STATUS_PATH = "/minimax-cloud/api/v1/signin/status";
const CLAIM_PATH = "/minimax-cloud/api/v1/signin/claim";
const CREDIT_DETAILS_PATH = "/minimax-cloud/api/v1/credit/details";
const TOKEN_PATH = "/oauth2/token";

// OAuth 常量（官方客户端 asar 里的公开值，写死不让用户改）。
const CLIENT_ID = "mcode-public";
const SCOPE = "agent.default";
const AUDIENCE = "agent-backend";

// 单日状态（asar SigninDayStatus）
export const STATUS_UPCOMING = 1;
export const STATUS_CLAIMABLE = 2;
export const STATUS_CLAIMED = 3;
export const STATUS_DISABLED = 4;

// 领取结果（asar SigninClaimResult）
export const CLAIM_CLAIMED = 1;
export const CLAIM_ALREADY = 2;

const PANEL_SCENES = [0, 1, 2, 3, 4];

const timeoutMs = (config) => {
  const raw = Number(config.timeoutMs);
  return Number.isFinite(raw) && raw > 0 ? raw : 30000;
};

const DEFAULT_TIMEZONE = "Asia/Shanghai";
export const timezoneOf = (ctx) => String(ctx.config.timezoneId || "").trim() || DEFAULT_TIMEZONE;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

// 有限数字。只认 number：字符串 "1" 不是这个接口的既定形态，
// 把它当数字收下等于替上游猜类型（余额的字符串形态另有 looseAmount 专门处理）。
function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// 余额金额：实测是字符串（"800.00"），也接受数字。
// ⚠ `Number('')` 是 0，先把空串挡掉，别把空串误读成 0 积分。
function looseAmount(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const roundCredits = (value) => Math.round(value * 100) / 100;

async function request(ctx, { method, host, path, query, token, body, contentType }) {
  const url = new URL(`https://${host}${path}`);
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, value);
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (contentType) headers["Content-Type"] = contentType;
  const init = { method, headers, signal: AbortSignal.timeout(timeoutMs(ctx.config)) };
  if (body !== undefined) init.body = body;
  const response = await ctx.fetch(url.toString(), init);
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
  return { status: response.status, payload };
}

const httpAuthFail = (status) => status === 401 || status === 403;

// 业务码：只有 base_resp.status_code 是非 0 数字才算错误。
function bizError(payload) {
  if (!isObject(payload)) return null;
  const base = payload.base_resp;
  if (!isObject(base)) return null;
  const code = finiteNumber(base.status_code);
  if (code === undefined || code === 0) return null;
  const msg = typeof base.status_msg === "string" ? base.status_msg.trim() : "";
  return { code, msg };
}

// 上游把「登录态失效」裹在 HTTP 200 的业务码里时（不是没有先例），只认文案里
// 明确指向凭据的说法 —— 不去猜具体数字码：猜错会把限流/参数错判成要重录。
const AUTH_MESSAGE_RE = /(?:token|登录|登陆).{0,8}(?:失效|过期|无效|非法)|invalid[_\s-]*(?:token|access)|unauthori[sz]ed|login\s+required|not\s+logged\s+in|未登录|认证失败|身份验证失败/i;
export const looksLikeAuthMessage = (msg) => AUTH_MESSAGE_RE.test(String(msg || ""));

function explainBiz(action, { code, msg }) {
  if (/timezone/i.test(msg)) {
    return `${action}失败：timezone_id 不合法（${msg || `code ${code}`}），请检查「工具配置」里的签到时区（如 Asia/Shanghai）`;
  }
  return `${action}失败：${msg || "业务错误"}（base_resp.status_code=${code}）`;
}

// 状态/领取是信封（业务字段在 data 下）；余额是平铺的。有 data 对象就用它，否则用顶层。
function unwrapData(payload) {
  return isObject(payload) && isObject(payload.data) ? payload.data : payload;
}

/**
 * 解析 7 天签到面板（照客户端 asar 的校验规则）。
 * 硬约束：days 恰好 7 条；day_no 为 1..7 不重复；points 非负有限；
 * bonus_points 可选但非负有限；is_today 是布尔；status ∈ {1,2,3,4}；
 * 最多 1 条 Claimable、最多 1 条 is_today。不合规返回 undefined，绝不编造。
 */
export function parsePanel(data) {
  if (!isObject(data)) return undefined;
  const scene = finiteNumber(data.scene);
  if (scene === undefined || !PANEL_SCENES.includes(scene)) return undefined;
  if (!Array.isArray(data.days) || data.days.length !== 7) return undefined;

  const days = [];
  const seen = new Set();
  let claimable = 0;
  let today = 0;
  for (const raw of data.days) {
    if (!isObject(raw)) return undefined;
    const dayNo = finiteNumber(raw.day_no);
    const points = finiteNumber(raw.points);
    const status = finiteNumber(raw.status);
    const bonusRaw = raw.bonus_points;
    const bonusPoints = bonusRaw === undefined ? 0 : finiteNumber(bonusRaw);
    if (dayNo === undefined || !Number.isInteger(dayNo) || dayNo < 1 || dayNo > 7) return undefined;
    if (seen.has(dayNo)) return undefined;
    if (points === undefined || points < 0) return undefined;
    if (bonusPoints === undefined || bonusPoints < 0) return undefined;
    if (typeof raw.is_today !== "boolean") return undefined;
    if (status === undefined || ![STATUS_UPCOMING, STATUS_CLAIMABLE, STATUS_CLAIMED, STATUS_DISABLED].includes(status)) return undefined;
    seen.add(dayNo);
    if (status === STATUS_CLAIMABLE) claimable += 1;
    if (raw.is_today) today += 1;
    days.push({ dayNo, points, bonusPoints, status, isToday: raw.is_today });
  }
  if (claimable > 1 || today > 1) return undefined;
  return { scene, days };
}

/** 把面板归约成签到要用的事实。 */
export function summarizePanel(panel) {
  const today = panel.days.find((day) => day.isToday) || null;
  const claimable = panel.days.find((day) => day.status === STATUS_CLAIMABLE) || null;
  const claimedToday = !!today && today.status === STATUS_CLAIMED;
  // 连续天数：从今日起往前数连续 Claimed（与客户端 getCurrentSigninStreak 同口径）
  const sorted = [...panel.days].sort((a, b) => a.dayNo - b.dayNo);
  const todayIndex = sorted.findIndex((day) => day.isToday);
  let streakDays = 0;
  if (todayIndex >= 0) {
    let index = sorted[todayIndex].status === STATUS_CLAIMED
      ? todayIndex
      : sorted[todayIndex].status === STATUS_CLAIMABLE ? todayIndex - 1 : -1;
    for (; index >= 0; index -= 1) {
      if (sorted[index].status !== STATUS_CLAIMED) break;
      streakDays += 1;
    }
  }
  const target = today || claimable;
  return {
    scene: panel.scene,
    today,
    claimable,
    claimedToday,
    streakDays,
    dailyPoints: target ? target.points : 0,
  };
}

export async function readStatus(ctx, token) {
  const result = await request(ctx, {
    method: "GET", host: API_HOST, path: STATUS_PATH,
    query: { timezone_id: timezoneOf(ctx) }, token,
  });
  if (httpAuthFail(result.status)) return { authFailed: true, status: result.status };
  if (result.status === 429) return { rateLimited: true, status: result.status };
  if (result.status < 200 || result.status >= 300) return { error: `签到状态查询失败：HTTP ${result.status}` };
  if (!isObject(result.payload)) return { error: "签到状态查询失败：响应不是 JSON 对象" };
  const biz = bizError(result.payload);
  if (biz) {
    if (looksLikeAuthMessage(biz.msg)) return { authFailed: true, status: result.status, bizCode: biz.code };
    return { error: explainBiz("签到状态查询", biz) };
  }
  const panel = parsePanel(unwrapData(result.payload));
  if (!panel) return { error: "签到状态响应结构异常：缺少合规的 7 天面板" };
  return { panel };
}

export async function claimOnce(ctx, token) {
  const result = await request(ctx, {
    method: "POST", host: API_HOST, path: CLAIM_PATH,
    query: { timezone_id: timezoneOf(ctx) }, token, body: "{}", contentType: "application/json",
  });
  if (httpAuthFail(result.status)) return { authFailed: true, status: result.status };
  if (result.status === 429) return { rateLimited: true, status: result.status };
  if (result.status < 200 || result.status >= 300) return { error: `领取失败：HTTP ${result.status}` };
  if (!isObject(result.payload)) return { error: "领取失败：响应不是 JSON 对象" };
  const biz = bizError(result.payload);
  if (biz) {
    if (looksLikeAuthMessage(biz.msg)) return { authFailed: true, status: result.status, bizCode: biz.code };
    return { error: explainBiz("领取", biz) };
  }
  const data = unwrapData(result.payload);
  const claimResult = finiteNumber(data.claim_result);
  if (claimResult === CLAIM_ALREADY) return { outcome: "already" };
  if (claimResult !== CLAIM_CLAIMED) {
    const seen = data.claim_result === undefined ? "缺失" : String(data.claim_result);
    return { error: `签到响应缺少有效的 claim_result（收到：${seen}），已按失败处理` };
  }
  const points = finiteNumber(data.points);
  const panel = parsePanel(data.panel);
  return {
    outcome: "claimed",
    points: points === undefined ? null : points,
    streakDays: panel ? summarizePanel(panel).streakDays : null,
  };
}

export async function readBalance(ctx, token) {
  const result = await request(ctx, { method: "GET", host: API_HOST, path: CREDIT_DETAILS_PATH, token });
  if (httpAuthFail(result.status)) return { authFailed: true, status: result.status };
  if (result.status === 429) return { error: "积分余额查询被限频（HTTP 429）" };
  if (result.status < 200 || result.status >= 300) return { error: `积分余额查询失败：HTTP ${result.status}` };
  if (!isObject(result.payload)) return { error: "积分余额查询失败：响应不是 JSON 对象" };
  const biz = bizError(result.payload);
  if (biz) return { error: explainBiz("积分余额查询", biz) };
  const data = unwrapData(result.payload);
  const details = Array.isArray(data.details) ? data.details : undefined;
  if (details === undefined && finiteNumber(data.total_count) === undefined) {
    return { error: "积分余额查询失败：响应缺少 details / total_count" };
  }
  let total = 0;
  for (const entry of details || []) {
    if (!isObject(entry)) continue;
    const remaining = looseAmount(entry.remaining_amount);
    if (remaining !== undefined) total += remaining;
  }
  return { total: roundCredits(total) };
}

// 续期被拒时 OAuth error 的终态码（照客户端 auth 的判据）。
const REFRESH_TERMINAL_RE = /^(?:invalid_grant|invalid_refresh_token|invalid_token|(?:refresh_token_|token_)?(?:expired|revoked)|expired_token)$/i;

const REFRESH_HINTS = {
  invalid_grant: "refreshToken 已失效、被轮换或与客户端不匹配（同一账号别在多处同时刷新），重新取一次凭据即可",
  invalid_refresh_token: "refreshToken 已失效或被轮换（同一账号别在多处同时刷新），重新取一次凭据即可",
  invalid_token: "refreshToken 已失效或被轮换，重新取一次凭据即可",
  invalid_client: "OAuth 客户端身份被拒（client_id 不对）",
};

async function refreshAccessToken(ctx, refreshToken) {
  if (!refreshToken) return { authFailed: true, error: "缺少 Refresh Token，无法续期，请重新取一次凭据" };
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: CLIENT_ID,
    scope: SCOPE,
    audience: AUDIENCE,
  });
  let response;
  try {
    response = await ctx.fetch(`https://${ACCOUNT_HOST}${TOKEN_PATH}`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(timeoutMs(ctx.config)),
    });
  } catch (error) {
    return { error: `续期请求失败：${String((error && error.message) || error)}` };
  }
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }

  if (!response.ok) {
    const err = isObject(payload) && typeof payload.error === "string" ? payload.error : "";
    const desc = isObject(payload) && (typeof payload.error_description === "string" ? payload.error_description : "");
    const terminal = response.status >= 400 && response.status < 500 && REFRESH_TERMINAL_RE.test(err);
    if (terminal || (response.status === 400 && err === "invalid_client")) {
      const hint = REFRESH_HINTS[err] || (err ? `续期被拒（${err}${desc ? `：${desc}` : ""}）` : "");
      return { authFailed: true, status: response.status, error: `续期被拒（HTTP ${response.status}${err ? ` · ${err}` : ""}）${hint ? `：${hint}` : "，需要重新取一次凭据"}` };
    }
    const seen = [`HTTP ${response.status}`, err, desc].filter(Boolean).join(" · ");
    return { error: `续期失败（${seen}）` };
  }

  if (!isObject(payload)) return { error: "续期失败：响应不是 JSON 对象" };
  const accessToken = typeof payload.access_token === "string" ? payload.access_token.trim() : "";
  const nextRefresh = typeof payload.refresh_token === "string" && payload.refresh_token.trim()
    ? payload.refresh_token.trim() : refreshToken;
  const expiresIn = finiteNumber(payload.expires_in);
  const tokenType = typeof payload.token_type === "string" ? payload.token_type : "";
  if (!accessToken) return { error: "续期失败：响应缺少 access_token" };
  if (tokenType && tokenType.toLowerCase() !== "bearer") return { error: `续期失败：token_type 不是 Bearer（${tokenType}）` };
  if (expiresIn === undefined || expiresIn <= 0) return { error: "续期失败：响应缺少有效的 expires_in" };
  if (typeof payload.scope === "string" && payload.scope.trim()) {
    const scopes = payload.scope.split(/\s+/).filter(Boolean);
    if (!scopes.includes(SCOPE)) return { error: `续期失败：响应 scope 不含 ${SCOPE}` };
  }
  // 过期时间只能由 expires_in 自算（access_token 不是 JWT），单位与全站 expiresAt 一致：秒
  return {
    cred: {
      accessToken,
      refreshToken: nextRefresh,
      expiresAt: String(ctx.now + Math.floor(expiresIn)),
    },
  };
}

/**
 * 保证手里的 access token 还能用。
 * 返回 { token, rotated? } 或 { error, authFailed? } 或 { token, warn }。
 * rotated 必须由调用方交回内核当场落盘：旧 refreshToken 已被这次调用消耗（一次性轮换）。
 */
export async function ensureToken(ctx, { force = false } = {}) {
  const cred = ctx.account.cred;
  const remaining = Number(cred.expiresAt || 0) - ctx.now;
  const rawAhead = Number(ctx.config.refreshAheadSec || 259200);
  const ahead = Number.isFinite(rawAhead) && rawAhead > 0 ? rawAhead : 259200;
  if (!force && remaining > 0 && remaining > ahead) return { token: cred.accessToken, expired: false };

  const exchanged = await refreshAccessToken(ctx, cred.refreshToken);
  if (exchanged.cred) {
    Object.assign(cred, exchanged.cred);
    return { token: exchanged.cred.accessToken, rotated: exchanged.cred };
  }
  if (remaining <= 0 || exchanged.authFailed) {
    // 快照里没写 expiresAt 时 remaining 为负 —— 第一次运行会顺势续期并写入到期时间，
    // 这也是 Trae 已有的做法：不猜一个日期假装知道。
    const detail = exchanged.error || `续期失败（HTTP ${exchanged.status ?? "-"}）`;
    return {
      error: `登录态已过期或无法确认：${detail}${/重新取/.test(detail) ? "" : "；需要重新取一次凭据"}`,
      authFailed: true,
    };
  }
  // 还没过期、只是后台续期抖动：沿用旧票，不把一次续期失败报成登录失效
  return { token: cred.accessToken, warn: exchanged.error || "续期未成功，本次沿用旧票" };
}

export const minimaxHosts = [API_HOST, ACCOUNT_HOST];