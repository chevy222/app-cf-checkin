import * as api from "./api.js";

// MiniMax Code 签到工具。
//
// 与别家最大的不同：凭据是 OAuth Bearer token（access_token 前缀 mmoat_，
// refresh_token 前缀 mmort_），不是 Cookie 也不是 JWT；没有验证码。
// 业务接口要带网关签名头 x-timestamp / x-signature（见 api.js）。
//   · 状态与领取都要带 timezone_id（签到按它结算「今天」）
//   · 业务码在 base_resp.status_code，HTTP 200 也可能是业务错误
//   · 今日已领 = is_today && status === 3
//   · points 已含 bonus_points，不相加；claim_result 1=领到、2=已领过
//   · access_token 解不出 exp，expiresAt 只能由续期响应的 expires_in 算出

export default {
  id: "minimax",
  name: "MiniMax Code",
  order: 60,
  summary: "每天签到领 MiniMax 积分",

  config: [
    {
      key: "timezoneId",
      label: "签到时区",
      type: "text",
      // 不设 required：代码里已有默认值 Asia/Shanghai，要求「先保存一次配置」才肯跑
      // 只会让刚加进来的工具在 cron 里静默空转（豆包那几项同理）。
      default: "Asia/Shanghai",
      help: "已预填默认 Asia/Shanghai：原样作为 timezone_id 传给上游，签到按这个时区结算「今天」。"
        + "用 IANA 时区名（如 Asia/Shanghai），写错上游会直接报 invalid timezone_id；不在中国时区才需要改，否则不用动（留空也回落到默认值）",
    },
    { key: "timeoutMs", label: "请求超时（毫秒）", type: "text", placeholder: "30000" },
    { key: "refreshAheadSec", label: "提前续期秒数", type: "text", placeholder: "259200（72 小时）" },
  ],

  creds: [
    {
      key: "accessToken",
      label: "Access Token",
      type: "textarea",
      required: true,
      secret: true,
      pattern: "^[^\\s]+$",
      patternMessage: "令牌里不能有空格（粘贴时别带上换行）",
      offline: "新增账号页的教程脚本（MiniMax 设备码登录）",
      help: "mmoat_ 开头的 OAuth 令牌（不是 JWT，解不出账号标识与到期时间）；过期会自动用下面的 Refresh Token 续期",
    },
    {
      key: "refreshToken",
      label: "Refresh Token",
      type: "textarea",
      required: true,
      secret: true,
      pattern: "^[^\\s]+$",
      patternMessage: "令牌里不能有空格",
      offline: "与 Access Token 同一次登录拿到",
      help: "mmort_ 开头；每次续期都会换出新串，内核当场写回，旧串用过一次即废（同一账号别在多处同时刷新）",
    },
    {
      key: "uid",
      label: "账号标识",
      type: "text",
      required: true,
      pattern: "^[A-Za-z0-9._-]{1,64}$",
      patternMessage: "只允许字母、数字、点、下划线、横线，最长 64",
      help: "令牌不是 JWT、解不出账号标识：自己起个固定代号（如 main）。它是账号的键名，建号后不要再改",
    },
    { key: "expiresAt", label: "令牌到期时间", type: "datetime", readonly: true },
  ],

  uidOf: (ctx) => String(ctx.values.uid || "").trim(),

  schedule: {
    // 上游按传给它的 timezone_id 结算「今天」；默认 Asia/Shanghai 即北京零点翻篇。
    // （若把签到时区改成别的时区，只影响上游判定，不影响本调度日的重试节奏。）
    resetHour: 0,
    notBeforeHour: 0,
    minIntervalSec: 1800,
    maxDaily: 3,
    backoff: [5, 10, 30],
  },

  hosts: api.minimaxHosts,

  // 常规一轮：换票 1 + 状态 1 + 领取 1 + 余额 1 = 4。
  // 状态/领取被鉴权拒绝后的强制换票是异常路径，与 Trae 同口径不计入 cost。
  steps: [
    {
      id: "checkin",
      label: "签到领积分",
      cost: 4,
      async run(ctx) {
        const ensured = await api.ensureToken(ctx);
        if (ensured.error) {
          return {
            status: ensured.authFailed === false ? "waiting" : "login_required",
            message: ensured.error, credits: 0, cred: null,
          };
        }
        let cred = ensured.rotated || null;
        let token = ensured.token;

        let status = await api.readStatus(ctx, token);
        if (status.authFailed) {
          // 这把票被上游提前判死了：强制续一次再读一遍，只一次
          const again = await api.ensureToken(ctx, { force: true });
          if (again.error || !again.rotated) {
            const why = again.error || again.warn;
            const seen = status.bizCode ? `code ${status.bizCode}` : `HTTP ${status.status}`;
            const transient = again.authFailed === false;
            return {
              status: transient ? "waiting" : "login_required",
              message: `签到状态被拒（${seen}），${transient ? "续期暂时失败，下一轮再试" : "续期也救不回来"}${why ? `：${why}` : ""}`,
              credits: 0, cred,
            };
          }
          cred = { ...(cred || {}), ...again.rotated };
          token = again.token;
          status = await api.readStatus(ctx, token);
          if (status.authFailed) return { status: "login_required", message: "签到状态查询被拒，强制续期后仍被拒，登录态确认失效", credits: 0, cred };
        }
        if (status.rateLimited) return { status: "rate_limited", message: "签到状态查询被限频（HTTP 429），按退避阶梯稍后再试", credits: 0, cred };
        if (status.error) return { status: "error", message: status.error, credits: 0, cred };

        const summary = api.summarizePanel(status.panel);
        const streakTail = summary.streakDays > 0 ? `（连续 ${summary.streakDays} 天）` : "";
        if (summary.claimedToday) {
          const todayPoints = summary.today && summary.today.points ? `，今日 +${summary.today.points} 积分` : "";
          return { status: "already", message: `今日已签到${todayPoints}${streakTail}`, credits: 0, cred };
        }
        if (!summary.claimable) {
          if (summary.today && summary.today.status === api.STATUS_DISABLED) {
            return { status: "inactive", message: "今日签到未开放（面板标为已停用）", credits: 0, cred };
          }
          if (summary.today && summary.today.status === api.STATUS_UPCOMING) {
            return { status: "pending", message: `今日签到尚未开始（第 ${summary.today.dayNo} 天）`, credits: 0, cred };
          }
          return { status: "error", message: `签到面板里既没有今日已领，也没有可领条目（scene=${status.panel.scene}）`, credits: 0, cred };
        }

        let claimed = await api.claimOnce(ctx, token);
        if (claimed.authFailed) {
          const seen = claimed.bizCode ? `code ${claimed.bizCode}` : `HTTP ${claimed.status}`;
          const again = await api.ensureToken(ctx, { force: true });
          if (again.error || !again.rotated) {
            const why = again.error || again.warn;
            const transient = again.authFailed === false;
            return {
              status: transient ? "waiting" : "login_required",
              message: `领取被拒（${seen}），${transient ? "续期暂时失败，下一轮再试" : "续期也救不回来"}${why ? `：${why}` : ""}`,
              credits: 0, cred,
            };
          }
          cred = { ...(cred || {}), ...again.rotated };
          token = again.token;
          claimed = await api.claimOnce(ctx, token);
          if (claimed.authFailed) {
            return { status: "login_required", message: `领取被拒（${seen}），强制续期后仍被拒，登录态确认失效`, credits: 0, cred };
          }
        }
        if (claimed.rateLimited) return { status: "rate_limited", message: "领取被限频（HTTP 429），按退避阶梯稍后再试", credits: 0, cred };
        if (claimed.error) return { status: "error", message: claimed.error, credits: 0, cred };
        if (claimed.outcome === "already") {
          return { status: "already", message: "今日已签到（上游判为已领过）", credits: 0, cred };
        }

        // 领取响应没带 points 时退回签到前状态面板里的当日 points（上游展示给用户的待领数），
        // 两者都没有就记 0 —— 不替上游编一个奖励数字。
        const gained = claimed.points !== null ? claimed.points : summary.dailyPoints;
        const balance = await api.readBalance(ctx, token);
        const tail = balance.error || balance.authFailed ? "（积分余额读取失败）" : `，积分余额 ${balance.total}`;
        const streak = claimed.streakDays !== null ? claimed.streakDays : summary.streakDays;
        const streakText = streak > 0 ? `（连续 ${streak} 天）` : "";
        return { status: claimed.outcome, message: `签到 +${gained} 积分${streakText}${tail}`, credits: gained, cred };
      },
    },
  ],

  // 「测试」按钮：只读签到状态与余额，不发领取
  async validate(ctx) {
    const ensured = await api.ensureToken(ctx);
    if (ensured.error) {
      return { status: ensured.authFailed === false ? "waiting" : "login_required", message: ensured.error };
    }
    const status = await api.readStatus(ctx, ensured.token);
    if (status.authFailed) {
      const seen = status.bizCode ? `code ${status.bizCode}` : `HTTP ${status.status}`;
      return { status: "login_required", message: `状态查询被拒（${seen}）` };
    }
    if (status.rateLimited) return { status: "rate_limited", message: "签到状态查询被限频（HTTP 429）" };
    if (status.error) return { status: "error", message: status.error };
    const summary = api.summarizePanel(status.panel);
    const state = summary.claimedToday
      ? "今日已签到"
      : summary.claimable
        ? `今日可领 +${summary.claimable.points} 积分`
        : summary.today && summary.today.status === api.STATUS_UPCOMING
          ? "今日签到尚未开始"
          : "今日没有可领条目";
    const streak = summary.streakDays > 0 ? `，连续 ${summary.streakDays} 天` : "";
    const balance = await api.readBalance(ctx, ensured.token);
    const tail = balance.error || balance.authFailed ? "" : `；积分余额 ${balance.total}`;
    return { status: "ok", message: `登录态有效：${state}${streak}${tail}` };
  },
};