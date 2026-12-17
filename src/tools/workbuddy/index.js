import * as api from "./api.js";
import { fmtCST, parseWindowEnd } from "../../core/time.js";

// WorkBuddy 签到工具。
//
// 这一家的形状与另两家完全不同：不是一个"领取"动作，而是 6 件互相有顺序依赖的事。
// 6 件事必须分轮跑：全塞进一次调用的话，单账号一轮最坏 31 次上游调用（6 步 cost 之和），
// 2 个账号串在同一次调用里就 62 次，必然撞穿免费版 50 次外部请求/调用的硬顶。撞顶之后冒出来的
// 症状是假的「可能登录态失效，请重新登录」，很多人因此天天重贴凭据，
// 而真正的原因是配额。
//
// 所以下面每个 cost 都是上界而不是均值，内核按 (账号 × 步骤) 排队：
// 装不下就整步顺延到下一轮，已完成的部分不重做。
const DRAWS_PER_ROUND = 5;
const OPENS_PER_ROUND = 5;
const TASKS_PER_ROUND = 3;
// 一次派发行程最多试几个地点：取 locations[0]，上游说它 "location not available" 就换下一个。
// 固定用第一个的话，那个地点一被下线就会**每轮都失败** —— 而那本来是一次请求就能绕开的。
// cost 里为这第二次尝试留了位置。
const DEPART_ATTEMPTS = 2;

// 这些任务**不走通用接领接口**。前端读任务列表前会先
// GET /v2/activity/growth/subscribe-task/status 刷新它们的订阅状态，本工具不做那一步，
// 于是读到的 not_accepted 是过期的（页面上它其实已经显示「进行中」），
// 据此去 accept 会被上游逐项判不通过 —— 2026-10-02 的日志就是
// 「接领部分失败：wb_wechat_oa_subscribe_task 未登记」。
// 它有自己的状态接口，等把正确流程量清楚再接；在那之前只跳过并如实说明，不猜。
const NO_ACCEPT_TASKS = new Set(["wb_wechat_oa_subscribe_task"]);

export default {
  id: "workbuddy",
  name: "WorkBuddy",
  order: 30,
  summary: "每日签到 + 成长中心（旅行 / 盲盒 / 抽奖 / 连签兑换 / 任务）",

  config: [
    { key: "timeoutMs", label: "请求超时（毫秒）", type: "text", placeholder: "30000" },
    { key: "refreshAheadSec", label: "提前续期秒数", type: "text", placeholder: "604800（7 天）" },
  ],

  creds: [
    {
      key: "accessToken",
      label: "Access Token",
      type: "textarea",
      required: true,
      secret: true,
      offline: "验证码换票走线下 PowerShell，界面不发验证码",
      help: "填**旧版桌面端**的明文 JWT（eyJ 开头）。新版桌面端存的是加密格式，本平台解不开，需按说明页走短信登录",
    },
    {
      key: "refreshToken",
      label: "Refresh Token",
      type: "textarea",
      required: true,
      secret: true,
      offline: "验证码换票走线下 PowerShell，界面不发验证码",
      help: "换出来的新串会被当场写回；旧串用过一次即废",
    },
    { key: "expiresAt", label: "令牌到期时间", type: "datetime", readonly: true },
  ],

  uidOf: (ctx) => api.uidFromToken(ctx.values),

  schedule: {
    resetHour: 0,        // 上游按北京零点判"今天签没签"，我们不在本地重算日子
    notBeforeHour: 0,    // 零点第一轮就跑，越早领越好
    minIntervalSec: 1800,
    maxDaily: 3,         // 每天最多尝试 3 次 = 首跑 + 2 次重试；限频不计入（走退避阶梯）
    backoff: [10, 30],   // 只兜住偶发限频，让它下一轮再来
  },

  hosts: api.workbuddyHosts,

  steps: [
    {
      id: "checkin",
      label: "每日签到",
      cost: 4,
      async run(ctx) {
        const guarded = await guard(ctx);
        if (guarded) return guarded;
        const status = await api.readStatus(ctx);
        const judged = api.judgeStatus(status);
        if (judged.verdict !== "claimable") {
          return { status: judged.verdict, message: judged.message, credits: 0, cred: ctx.rotated };
        }
        const verdict = api.judgeClaim(await api.submitCheckin(ctx));
        if (verdict.status !== "claimed") return { ...verdict, cred: ctx.rotated };

        // 领完再读一次状态：领取接口只回 credit，连签天数与累计积分要另问
        const after = await api.readStatus(ctx);
        return {
          status: "claimed",
          message: [`签到 +${verdict.credits}`, ...api.streakFacts(after.payload)].join("，"),
          credits: verdict.credits,
          cred: ctx.rotated,
        };
      },
    },
    {
      id: "travel",
      label: "旅行：领到站礼物并派新行程",
      // 最坏：1 读状态 + 1 领奖 + 1 读配置 + 2 派发（第一个地点不可用时换下一个再试）
      cost: 5,
      async run(ctx) {
        const guarded = await guard(ctx);
        if (guarded) return guarded;
        // 只读一次状态：state / daily_limit_reached 都在这份响应里。分几次读会把 cost 顶上去，
        // 而 cost 是预算判定的依据。
        const first = await api.readTravelStatus(ctx);
        if (api.isAuthFail(first)) return { status: "login_required", message: "旅行状态被拒", credits: 0, cred: ctx.rotated };
        if (first.status === 429) return { status: "rate_limited", message: "旅行状态查询被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
        if (first.status >= 400) return { status: "error", message: `旅行状态查询失败：HTTP ${first.status}`, credits: 0, cred: ctx.rotated };
        const state = api.dig(first.payload, "state");

        if (state === "arrived") {
          const claimed = await api.claimTravel(ctx);
          const reward = api.num(api.dig(claimed.payload, "reward_credit"));
          if (claimed.status === 429) return { status: "rate_limited", message: "到站礼物领取被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
          if (claimed.status >= 400 || reward === null) {
            // 领奖失败就**不派新行程**：一失败就当 idle 去派，会把这次已到站的礼物顶掉，等于白丢。
            // claim 没成功就说明这趟行程还没结束（上游那边 state 仍是 arrived），下一轮会再试领。
            return { status: "error", message: `到站礼物领取失败（HTTP ${claimed.status}），本次不派新行程`, credits: 0, cred: ctx.rotated };
          }
          // 领到就**接着派下一趟**：礼物已经到手（积分已发），派新行程只是开下一程，顶不掉任何东西。
          // 派完当天收工（claimed），不再每 30 分钟轮询等到站——下一趟的到站礼物留到明天签到时一起领。
          const departed = await departNext(ctx);
          if (departed.limit) return { status: "inactive", message: `到站礼物 +${reward}，今日旅行次数已用尽`, credits: reward, cred: ctx.rotated };
          if (departed.inflight) return { status: "claimed", message: `到站礼物 +${reward}，已在旅途中`, credits: reward, cred: ctx.rotated };
          if (departed.rateLimited) return { status: "rate_limited", message: `到站礼物 +${reward}，但派新行程被限频（HTTP 429）`, credits: reward, cred: ctx.rotated };
          if (departed.error) return { status: "error", message: `到站礼物 +${reward}，但${departed.error}`, credits: reward, cred: ctx.rotated };
          return { status: "claimed", message: `到站礼物 +${reward}，新行程已派 → ${departed.place}${departed.hours ? `（${departed.hours} 小时后回）` : ""}`, credits: reward, cred: ctx.rotated };
        }

        // 上游正在走。到站时间由它决定，当天收工不再轮询——到站礼物留到明天签到时一起领。
        // 之前这里返回 waiting，每 30 分钟检查一次，纯属浪费请求。
        if (state === "traveling") return { status: "claimed", message: "旅行在途中，到站礼物明天再领", credits: 0, cred: ctx.rotated };

        // 今日趟数用尽 —— 这是这步**唯一**当天收工的情况。
        if (api.dig(first.payload, "daily_limit_reached")) {
          return { status: "inactive", message: "今日旅行次数已用尽", credits: 0, cred: ctx.rotated };
        }

        const departed = await departNext(ctx);
        if (departed.limit) return { status: "inactive", message: "今日旅行次数已用尽", credits: 0, cred: ctx.rotated };
        if (departed.inflight) return { status: "claimed", message: "已在旅途中，到站礼物明天再领", credits: 0, cred: ctx.rotated };
        if (departed.rateLimited) return { status: "rate_limited", message: "派新行程被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
        if (departed.error) return { status: "error", message: departed.error, credits: 0, cred: ctx.rotated };
        return { status: "claimed", message: `已派新行程 → ${departed.place}${departed.hours ? `（${departed.hours} 小时后回）` : ""}`, credits: 0, cred: ctx.rotated };
      },
    },
    {
      id: "blindbox",
      label: "开盲盒",
      // cost 是**预约**：这一步向预算申请的外部请求上界 = 1 次读额度 + OPENS_PER_ROUND 次开盒。
      // 它必须与函数里 want 的上界**同口径** —— want 也是三者取最小，其中一项就是
      // OPENS_PER_ROUND，所以这里的 6 是真话。改这里之前先读函数里那段变量说明。
      cost: 1 + OPENS_PER_ROUND,
      async run(ctx) {
        const guarded = await guard(ctx);
        if (guarded) return guarded;
        const quota = await api.readQuota(ctx);
        if (quota.status === 429) return { status: "rate_limited", message: "盲盒额度查询被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
        if (quota.status >= 400) return { status: "error", message: `盲盒额度查询失败：HTTP ${quota.status}`, credits: 0, cred: ctx.rotated };
        const affordable = api.num(api.dig(quota.payload, "affordable")) || 0;
        if (affordable === 0) return { status: "ok", message: "能量不够开盲盒", credits: 0, cred: ctx.rotated };

        // 一轮开几个由上游的 max_open_count 决定（前端读的就是这个字段，不是 affordable）。
        // 缺失时回落到本地常量：宁可少开几个，也不能因为读不到上限就放开手——
        // 这个接口没有幂等键，每调一次服务端真扣 10 点能量，多开就是白花。
        //
        // ⚠️ 这一步的变量逐个说明（读代码时最容易看岔的地方）：
        //   affordable      —— 上游说"你现在付得起几次"。是**余额**口径，可能远大于本轮该开的数。
        //   max_open_count  —— 上游说"一次最多允许开几个"。是**单次上限**口径。
        //   OPENS_PER_ROUND —— 本地常量 5。本平台自己给自己定的每轮上限。
        //   cap             —— 真正采用了谁：用的是 max_open_count，读不到才回落到 OPENS_PER_ROUND。
        //   want            —— 本轮打算开几次 = 三者取最小，同时就是下面的循环次数。
        //   opened          —— 真正开成功的次数（循环里每成功一发才 +1），用来算 left。
        //   left            —— affordable - opened。> 0 就报 partial，下一轮接着开。
        //   cost（在步骤声明上，不在这里）—— 本步向预算**预约**的外部请求上界 = 1 + OPENS_PER_ROUND = 6。
        //
        // ⚠️ want 里**必须**同时带上 OPENS_PER_ROUND。三个 min 各管一件事，职责不重叠：
        //   affordable      —— 别要超过付得起的次数（否则上游返业务错，请求白花）；
        //   cap             —— 尊重上游的单次上限（上游说 2 就开 2，不放宽）；
        //   OPENS_PER_ROUND —— 保护自己的预算（上游说 50 也只开 5），**让上面 cost 的 6 成为真话**。
        //   少了第三项，上游一放开就会发出远超预约的请求数：撞上自限 50 后 trackedFetch 拒答，
        //   这一步被 catch 成「失败」，而且同轮排在后面的账号全部拿不到额度。
        //   ⚠️ 也不能反过来靠调大 cost 修：cost 是**开跑之前**的静态准入判据
        //   （budget.fits(step.cost)），填一个大于自限 50 的值会让这一步被标成 unreachable、
        //   永远排不进，比现状更糟。
        //   历史（2026-10-02 修）：4456150 把本地常量从 min() 里**替换**掉（而不是加成第三项），
        //   同时在 cost 上方新写了一句"上界用本地常量、不跟着 max_open_count 变"——
        //   那句描述的是改动**前**的事实，于是注释替一个已经不成立的不变量背了书，
        //   而当时的测试只守"上游给 2 就开 2"，没有任何一条把 want 与 cost 放在一起看。
        const cap = api.num(api.dig(quota.payload, "max_open_count")) || OPENS_PER_ROUND;
        const want = Math.min(affordable, cap, OPENS_PER_ROUND);
        let opened = 0;
        let credits = 0;
        let limited = false;
        // 开出来的是什么也记下来：每开一次真扣 10 点能量，日志只写「+3」看不出这 10 点
        // 花得值不值（旧脚本报的就是「名字(品质)」）。
        const labels = [];
        for (let i = 0; i < want; i += 1) {
          const result = await api.openBlindbox(ctx);
          if (result.status === 429) { limited = true; break; }
          if (result.status >= 400 || api.codeOf(result.payload) !== 0) break;
          const items = api.dig(result.payload, "results") || [];
          // firstCredit 不是冗余：上游把积分挂在 data 层、item 层、instance 层、
          // template 层都可能，只读 item.credit 时能量已经扣了、积分却报 0
          credits += items.map((item) => api.firstCredit(result.payload, item)).reduce((a, b) => a + b, 0);
          for (const item of items) {
            const label = api.blindboxItemLabel(item);
            if (label) labels.push(label);
          }
          opened += 1;
        }
        if (opened === 0) {
          if (limited) return { status: "rate_limited", message: "开盲盒被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
          return { status: "error", message: `有 ${affordable} 个额度但第一发就没成（响应异常）`, credits: 0, cred: ctx.rotated };
        }
        const left = affordable - opened;
        return {
          status: (left > 0 || limited) ? "partial" : "claimed",
          message: `开 ${opened} 个 +${credits}${labels.length ? `：${labels.join("、")}` : ""}${limited ? "（中途被限频 HTTP 429）" : ""}${left > 0 ? `，还能开 ${left} 个下一轮再开` : ""}`,
          credits,
          cred: ctx.rotated,
        };
      },
    },
    {
      id: "lottery",
      label: "抽奖",
      cost: 1 + DRAWS_PER_ROUND,
      async run(ctx) {
        const guarded = await guard(ctx);
        if (guarded) return guarded;
        const chances = await api.readChances(ctx);
        if (api.isAuthFail(chances)) return { status: "login_required", message: "抽奖次数查询被拒", credits: 0, cred: ctx.rotated };
        if (chances.status === 429) return { status: "rate_limited", message: "抽奖次数查询被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
        if (chances.status >= 400) return { status: "error", message: `抽奖次数查询失败：HTTP ${chances.status}`, credits: 0, cred: ctx.rotated };
        const balance = api.num(api.dig(chances.payload, "balance")) || 0;
        if (balance === 0) return { status: "ok", message: "没有抽奖机会", credits: 0, cred: ctx.rotated };

        const want = Math.min(balance, DRAWS_PER_ROUND);
        let drew = 0;
        let credits = 0;
        // 金额与奖名分开记：抽奖的积分是**异步到账**的（抽奖响应里前端只读
        // prize_code / prize_name / reward_id，结果弹窗那句「积分已发放，将在几分钟内到账」
        // 是写死的），所以"响应里没有金额"是常态而不是异常。
        const named = [];
        let blank = 0;
        let limited = false;
        for (let i = 0; i < want; i += 1) {
          const drawn = await api.drawOnce(ctx);
          // HTTP 层失败与业务层失败都要停手。只看 status 会把"上游 200 + code=非0
          // （机会已被别的端用掉 / 活动关闭 / 被风控）"读成"抽了一次但没中奖"：
          // 日志里报的次数是假的，后面的 left = balance - drew 也跟着算错，
          // 而 left 正是 partial 判定的基础。
          // code 缺失（null）不算失败 —— 那是"上游没给这个字段"，不是"给了个错值"，
          // 与 codeOf 的语义一致。（blindbox 那边写成 !== 0，是因为它的桩与上游都稳定给 code。）
          if (drawn.status === 429) { limited = true; break; }
          const code = api.codeOf(drawn.payload);
          if (drawn.status >= 400 || (code !== null && code !== 0)) break;
          const granted = api.drawCredit(drawn.payload);
          if (granted) {
            credits += granted;
          } else {
            const name = api.prizeNameOf(drawn.payload);
            if (name) named.push(name); else blank += 1;
          }
          drew += 1;
        }
        if (drew === 0) {
          if (limited) return { status: "rate_limited", message: "抽奖被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
          return { status: "error", message: `有 ${balance} 次机会但第一发就没成（响应异常）`, credits: 0, cred: ctx.rotated };
        }
        const left = balance - drew;
        // 拿不到金额就报奖名；**绝不用 `+0`** —— 那是拿一个假测量值冒充"没中奖"，
        // 而用户其实中了（只是几分钟后才到账）。零与"不知道"必须分开说。
        const bits = [];
        if (named.length) bits.push(`上游只回奖名：${named.join("、")}`);
        if (blank) bits.push(`${blank} 次上游没回结果`);
        if (limited) bits.push("中途被限频 HTTP 429");
        const note = bits.length ? `（${bits.join("；")}）` : "";
        return {
          status: left > 0 ? "partial" : "claimed",
          message: `抽 ${drew} 次${credits ? ` +${credits}` : ""}${note}${left > 0 ? `，还剩 ${left} 次下一轮抽` : ""}`,
          credits,
          cred: ctx.rotated,
        };
      },
    },
    {
      id: "redeem",
      label: "连签兑换",
      cost: 1 + api.workbuddyRedeemTiers.length,
      async run(ctx) {
        const guarded = await guard(ctx);
        if (guarded) return guarded;
        const streak = await api.readStreak(ctx);
        if (api.isAuthFail(streak)) return { status: "login_required", message: "连签天数查询被拒", credits: 0, cred: ctx.rotated };
        if (streak.status === 429) return { status: "rate_limited", message: "连签天数查询被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
        if (streak.status >= 400) return { status: "error", message: `连签天数查询失败：HTTP ${streak.status}`, credits: 0, cred: ctx.rotated };
        const days = api.num(api.dig(api.dig(streak.payload, "streak"), "days")) || 0;
        const unlocked = api.workbuddyRedeemTiers.filter((row) => days >= row.days);
        if (unlocked.length === 0) {
          // 报 ok（界面显示"正常"）而不是 inactive（"活动未开"）：活动本身开着，
          // 只是连续使用天数没到 —— 一个月里绝大多数天都在 7 天以下，这是常态，
          // 与"没有抽奖机会""没有待领的任务奖励"同类。使用者明确指出"活动未开"是误导。
          return { status: "ok", message: `连续使用 ${days} 天，还没到任何兑换档`, credits: 0, cred: ctx.rotated };
        }

        let credits = 0;
        let redeemed = 0;
        let failed = 0;
        let limited = false;
        const notes = [];
        for (const row of unlocked) {
          const result = await api.redeemTier(ctx, row.tier);
          // 409 = 这一档已经换过，403 = 天数不够 —— 两种都是"正常无事"，不是失败
          if (result.status === 409 || result.status === 403) { notes.push(`${row.tier} 已换或不够`); continue; }
          if (result.status === 429) { limited = true; notes.push(`${row.tier} 被限频 HTTP 429`); break; }
          if (result.status >= 400 || api.codeOf(result.payload) !== 0) { failed += 1; notes.push(`${row.tier} 失败（HTTP ${result.status}）`); continue; }
          const granted = api.firstCredit(result.payload, null);
          credits += granted;
          redeemed += 1;
          notes.push(`${row.tier} +${granted}`);
        }
        if (!redeemed && limited) return { status: "rate_limited", message: `兑换被限频（HTTP 429）：${notes.join("、")}`, credits: 0, cred: ctx.rotated };
        if (!redeemed && failed) return { status: "error", message: `兑换全部失败：${notes.join("、")}`, credits: 0, cred: ctx.rotated };
        return {
          status: redeemed && (failed || limited) ? "partial" : (redeemed ? "claimed" : "ok"),
          message: `${redeemed} 档兑换：${notes.join("、")}`,
          credits,
          cred: ctx.rotated,
        };
      },
    },
    {
      id: "tasks",
      label: "领任务奖励",
      // 1 读列表 + 最多 1 次批量 accept + 最多 1 次回读确认 + 最多 3 次 claim
      cost: 3 + TASKS_PER_ROUND,
      async run(ctx) {
        const guarded = await guard(ctx);
        if (guarded) return guarded;
        const listed = await api.readTasks(ctx);
        if (api.isAuthFail(listed)) return { status: "login_required", message: "任务列表被拒", credits: 0, cred: ctx.rotated };
        if (listed.status === 429) return { status: "rate_limited", message: "任务列表查询被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
        if (listed.status >= 400) return { status: "error", message: `任务列表查询失败：HTTP ${listed.status}`, credits: 0, cred: ctx.rotated };
        const tasks = api.dig(listed.payload, "tasks") || [];

        // 状态机按 accept_status 分流，页面上实测过 18 个任务的真实取值：
        //   not_accepted 未接领 → accept（NO_ACCEPT_TASKS 里的除外，见那个常量的说明）
        //   in_progress / accepted  进行中或已接领但没做完 → 等，本轮什么都不做
        //   completed 已完成待领奖 → claim
        //   claimed 已领 → 跳过
        // 不能只判 `!== "claimed"`：completed（已完成待领）会被当成"还没领"去发 accept，
        // 上游对已完成任务再接领一律 400 invalid request，任务奖励就永远卡在"完成但没领"。
        //
        // has_reward 仍要看：black_cat 这类任务是 in_progress 且 reward_credit=0，
        // 光看状态会把它算进来。
        //
        // 时间窗与锁也要看（实测：Buddy_App_QQ 到 10-10、Expert_lighthouse 到 11-13）：
        // · locked=true 是"还没到上线时间"（链式任务每天零点解一环），打了也是白打；
        // · valid_end 已过期的任务不该再去 claim —— 那是我们不想做的上游交互，
        //   而且症状会是 400，用户看不出是"过期了"还是"任务坏了"。
        // 这两种都只跳过、如实说明，不当成失败。
        const nowMs = ctx.now * 1000;
        const blocked = [];
        const usable = tasks.filter((task) => {
          if (task.locked === true) {
            blocked.push(`${task.task_code}（未到上线时间${task.valid_start ? `，${String(task.valid_start).slice(0, 10)} 解锁` : ""}）`);
            return false;
          }
          const endsAt = parseWindowEnd(task.valid_end);
          if (endsAt !== null && endsAt < nowMs) {
            blocked.push(`${task.task_code}（${fmtCST(Math.floor(endsAt / 1000))} 已过期）`);
            return false;
          }
          return true;
        });

        const ready = usable.filter((task) => task.accept_status === "completed" && task.has_reward);
        const notAccepted = usable.filter((task) => task.accept_status === "not_accepted" && task.has_reward);
        const pending = notAccepted.filter((task) => !NO_ACCEPT_TASKS.has(task.task_code));
        const blockNote = blocked.length ? `，跳过 ${blocked.length} 个不可领的任务：${blocked.join("、")}` : "";
        // 被排除的那几个必须如实说出来：静默消失比报错更坏，用户会以为它们已经被处理过了。
        const skipAccept = notAccepted.filter((task) => NO_ACCEPT_TASKS.has(task.task_code)).map((task) => task.task_code);
        const skipNote = skipAccept.length
          ? `，不走接领：${skipAccept.join("、")}（要先刷新订阅状态，本工具不做那一步）`
          : "";

        // 接领是"预告"性质的：领奖还要等任务真的完成，发 accept 只是开通。
        // 一次批量发完（有上界），不为它们记积分 —— 积分要等 claim 之后才有。
        //
        // 不信任 200：顶层 code=0 只说明这个请求被接受，逐项结果在 data.results[].status。
        // 更要紧的是上游存在"请求成功但没登记"的形态，所以再回读一次任务列表，
        // 用 accept_status 的真实变化来确认 —— 宁可报"可能没登记上"，也不谎报已接领：
        // 谎报会让下一轮看不出该重试什么。
        let acceptedNote = "";
        if (pending.length > 0) {
          const batch = pending.slice(0, TASKS_PER_ROUND);
          const accepted = await api.acceptTasks(ctx, batch.map((task) => task.task_code));
          if (accepted.status === 429) return { status: "rate_limited", message: "任务接领被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
          if (accepted.status >= 400) {
            const code = api.codeOf(accepted.payload);
            const msg = String((accepted.payload && (accepted.payload.msg ?? accepted.payload.message)) ?? "");
            // 缺前置是"新账号必撞"的形态：报错原文只有 task_code，对使用者没有行动价值。
            // 不自动补 —— 领养 Buddy 是一整条业务链路，误操作上游状态的代价比说清代价大。
            const hint = api.prerequisiteHint(msg);
            acceptedNote = `，接领失败 HTTP ${accepted.status}${code !== null ? ` code=${code}` : ""}`
              + `${hint ? ` —— ${hint}` : msg ? ` ${msg}` : ""}`;
          } else {
            const perItem = api.acceptResults(accepted.payload);
            // ok 与 known 要分开用：`known=false` 是"认不出上游给的这个形状"，
            // **不是失败**。原来 `!row.ok` 把两者混成一种，于是认不出来被报成
            // 「接领部分失败：xxx 未登记」—— 一个健康账号被说成上游没登记。
            const rejected = perItem ? perItem.filter((row) => row.known && !row.ok) : [];
            const unknown = perItem ? perItem.filter((row) => !row.known) : [];
            if (rejected.length || unknown.length) {
              const parts = [];
              if (rejected.length) {
                parts.push(`接领部分失败：${rejected.map((row) => {
                  const hint = api.prerequisiteHint(row.message);
                  return `${row.code || "?"} ${hint || row.message || "上游没给原因"}`;
                }).join("、")}`);
              }
              if (unknown.length) {
                parts.push(`接领结果无法判定（上游返回的形状不认识，不当作失败）：${unknown.map((row) => row.code || "?").join("、")}`);
              }
              acceptedNote = `，${parts.join("；")}`;
            } else if (perItem) {
              acceptedNote = `，已接领 ${perItem.length} 个新任务（等完成后才能领）`;
            } else {
              // 上游没给逐项结果：只能靠回读确认，否则就如实说不确定
              const after = await api.readTasks(ctx);
              if (after.status === 429) return { status: "rate_limited", message: "任务接领后回读被限频（HTTP 429）", credits: 0, cred: ctx.rotated };
              if (after.status >= 400) {
                acceptedNote = `，接领后回读失败（HTTP ${after.status}），无法确认是否登记`;
              } else {
                const nowCodes = new Set(batch.map((task) => task.task_code));
                const landed = (api.dig(after.payload, "tasks") || [])
                  .filter((task) => nowCodes.has(task.task_code) && task.accept_status !== "not_accepted").length;
                acceptedNote = landed === batch.length
                  ? `，已接领 ${landed} 个新任务（等完成后才能领）`
                  : `，接领后回读只确认了 ${landed}/${batch.length} 个，其余可能没登记上`;
              }
            }
          }
        }

        if (ready.length === 0) {
          return { status: "ok", message: `没有待领的任务奖励${blockNote}${acceptedNote}${skipNote}`, credits: 0, cred: ctx.rotated };
        }

        // 可领数量必须有上界：不封顶的话一轮能打出 1 + T 次调用，T 由上游决定
        const batch = ready.slice(0, TASKS_PER_ROUND);
        let claimedCount = 0;
        let credits = 0;
        let limited = false;
        const failed = [];
        for (const task of batch) {
          const result = await api.claimTask(ctx, task.task_code);
          if (result.status === 429) { limited = true; break; }
          if (result.status >= 400) {
            // 失败原因必须进 message —— 这是这条运行日志唯一的诊断出口，
            // 只写"全部失败"的话，401（凭据要重录）和 404（任务已下架）在界面上长得一样
            const code = api.codeOf(result.payload);
            const msg = String((result.payload && (result.payload.msg ?? result.payload.message)) ?? "");
            failed.push(`${task.task_code} HTTP ${result.status}${code !== null ? ` code=${code}` : ""}${msg ? ` ${msg}` : ""}`.trim());
            continue;
          }
          // 积分与能量从响应里读，不从任务列表里猜：页面实测响应形状是
          // { already_claimed, credit, energy, badge, share_uuid }。
          // already_claimed=true 表示别的端已经领过，这时上游不再发奖，
          // 照实报 0 而不是把列表里的 reward_credit 算进来（那是虚账）。
          if (api.dig(result.payload, "already_claimed") === true) {
            failed.push(`${task.task_code} 上游报已领过`);
            continue;
          }
          claimedCount += 1;
          credits += api.num(api.dig(result.payload, "credit")) || 0;
        }
        if (limited) failed.push("中途被限频 HTTP 429");
        const failNote = failed.length ? `，失败：${failed.join("；")}` : "";
        if (claimedCount === 0) {
          if (limited) return { status: "rate_limited", message: `任务奖励领取被限频（HTTP 429）${failNote}`, credits: 0, cred: ctx.rotated };
          return { status: "error", message: `${batch.length} 个任务领取全部失败${failNote}`, credits: 0, cred: ctx.rotated };
        }
        const left = ready.length - claimedCount;
        return {
          status: (left > 0 || limited) ? "partial" : "claimed",
          message: `领到 ${claimedCount} 个任务奖励 +${credits}${failNote}${blockNote}${acceptedNote}${skipNote}${left > 0 ? `，还有 ${left} 个下一轮领` : ""}`,
          credits,
          cred: ctx.rotated,
        };
      },
    },
  ],

  // 「测试」按钮：只读签到状态与活动开关，一次写操作都不发
  async validate(ctx) {
    const guarded = await guard(ctx);
    if (guarded) return { status: guarded.status, message: guarded.message };
    const judged = api.judgeStatus(await api.readStatus(ctx));
    if (judged.verdict === "claimable") return { status: "ok", message: "登录态有效，今日尚未签到" };
    return { status: judged.verdict === "already" ? "ok" : judged.verdict, message: judged.message };
  },
};

// 派新行程。取 locations[0]，被拒就按上游的说法分流；"地点不可用"换下一个再试一次。
// 返回四选一：{ place } 派成了 / { limit } 今日趟数用尽 / { inflight } 已在途中 / { error }。
async function departNext(ctx) {
  const config = await api.readTravelConfig(ctx);
  if (config.status === 429) return { rateLimited: true };
  if (config.status >= 400) return { error: `旅行配置查询失败：HTTP ${config.status}` };
  const locations = api.dig(config.payload, "locations") || [];
  if (!locations.length) return { error: "旅行配置里没有可选地点" };
  const rejected = [];
  for (const place of locations.slice(0, DEPART_ATTEMPTS)) {
    const depart = await api.departTravel(ctx, place.id);
    if (depart.status < 400) {
      // 派成了就以**上游的响应**为准报地点与时长（旧脚本 worker.js:608-610 就是这么做的：
      // `dig(body,"location").name` + `duration_hours`）。拿不到才退回配置里的名字 ——
      // 上游确认过的那个地点比我们自己挑的更可信，时长也只有响应里有。
      const loc = api.dig(depart.payload, "location") || {};
      return {
        place: (typeof loc.name === "string" && loc.name.trim()) || place.name || place.id,
        hours: api.num(api.dig(depart.payload, "duration_hours")) ?? api.num(loc.duration_hours),
      };
    }
    const why = api.classifyDepartFailure(depart);
    if (why.kind === "limit") return { limit: true };
    // "already traveling" 是幂等应答：这一趟已经在走了，不是失败。
    if (why.kind === "traveling") return { inflight: true };
    if (why.kind === "location") { rejected.push(place.name || place.id); continue; }
    return { error: `派新行程失败：${why.message}` };
  }
  return { error: `派新行程失败：${rejected.join("、")} 都不可用` };
}

// 动手之前先确认这把票还能用。换出来的新串挂在 ctx.rotated 上，
// 由这一步的返回值带回内核当场落盘 —— 旧串已经被这次调用消耗掉了。
async function guard(ctx) {
  const result = await api.ensureAuth(ctx);
  if (result.rotated) ctx.rotated = result.rotated;
  if (result.error) {
    return {
      status: result.authFailed ? "login_required"
        : result.rateLimited ? "rate_limited"
          : (result.transient ? "waiting" : "error"),
      message: result.error,
      credits: 0,
      cred: result.rotated || null,
    };
  }
  return null;
}
