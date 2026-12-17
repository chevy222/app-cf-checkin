import qoder from "./qoder/index.js";
import trae from "./trae/index.js";
import workbuddy from "./workbuddy/index.js";
import yun69 from "./69yun/index.js";
import doubao from "./doubao/index.js";
import minimax from "./minimax/index.js";

// 加工具只改这一个文件：import + 放进数组。内核与界面都不许出现按 id 分支的代码。
//
// 字段 key 的两条保留字：不得用 "pwd"（会和表单携带访问口令的隐藏字段同名，
// 导致口令被当成工具凭据写进 KV），也不得用 "label"（界面层的通用备注名字段）。
//
// 顺序由 order 决定（界面与调度都按它排），这里的书写顺序不作为依据。
const REGISTERED = [qoder, trae, workbuddy, yun69, doubao, minimax];

// 启动期自检：宁可部署时直接报错，也不要等到有人打开首页才 500 且信息毫无指向。
//
// 抽成导出函数而不是内联在模块体里：内联的话"少写一个字段"这条守卫**本身没人守** ——
// 测试没法把它拿出来调。导出之后测试可以拿一个残缺的工具去调它，确认它真的会抛。
export function checkToolContract(tool) {
  const bad = (msg) => {
    throw new Error(`工具注册表不完整：${tool && tool.id} — ${msg}`);
  };
  if (!tool || !tool.id || !tool.name) bad("缺少 id 或 name");
  if (!Array.isArray(tool.steps) || tool.steps.length === 0) bad("steps 必须是非空数组");
  if (tool.steps.some((s) => !s.id || !Number.isFinite(s.cost) || s.cost <= 0)) bad("每个步骤必须有 id 与正数 cost");
  // 缺了这条，忘记写 run 的工具要等到第一次调度才炸，而且报错信息毫无指向
  if (tool.steps.some((s) => typeof s.run !== "function")) bad("每个步骤必须实现 run()");
  // schedule 的存在性必须先判：下一句要读 tool.schedule.backoff，缺声明时那里会先抛
  // TypeError（"读取 undefined 的 backoff"），把"你没声明 schedule"这条真正的信息盖掉。
  if (!tool.schedule) bad("必须声明 schedule");
  if (!Array.isArray(tool.schedule.backoff)) bad("schedule.backoff 必须是数组");
  for (const key of ["resetMinute", "notBeforeMinute"]) {
    const minute = tool.schedule[key];
    if (minute !== undefined && (!Number.isInteger(minute) || minute < 0 || minute > 59)) {
      bad(`schedule.${key} 必须是 0–59 的整数`);
    }
  }
  if (!Array.isArray(tool.creds)) bad("必须声明 creds 数组");
  // 出口白名单必须是非空数组：trackedFetch 在它为空时**拒绝一切出站请求**（fail-closed，
  // 见 budget.js）。少了这条自检，忘记写 hosts 的工具会一路通过部署与全部测试，
  // 然后在运行时静默失去"凭据只能打到自己家"这道硬闸 —— 而那正是合并部署后最大的风险。
  if (!Array.isArray(tool.hosts) || tool.hosts.length === 0) bad("必须声明非空 hosts 数组（出口域名白名单）");
  // 账号标识只有一个来源：uidOf —— 一个"拿到表单值、算出账号身份"的函数。
  // 内核不认识任何具体站点，没法凭空知道"这个工具的账号叫什么"，所以只能由工具回答。
  // 三家在用的都是 uidOf：Qoder 与 WorkBuddy 解 JWT 的 sub（0 次子请求），
  // Trae 问一次 GetUserInfo（1 次子请求）。
  if (!tool.uidOf) bad("必须声明 uidOf（函数：拿到表单值，返回账号标识）");
  if (typeof tool.uidOf !== "function") bad("uidOf 必须是函数");
  if ([...tool.config || [], ...tool.creds].some((f) => f.key === "pwd" || f.key === "label")) {
    bad("字段 key 不得使用保留字 pwd / label");
  }
  // hidden 只影响界面清单是否露出（见 visibleTools）；写错类型会让过滤结果静默失真
  if (tool.hidden !== undefined && typeof tool.hidden !== "boolean") bad("hidden 只能是布尔值");
  // notice 是新增账号页顶部的醒目提示：kind 只认三档配色，text 必填
  if (tool.notice !== undefined) {
    if (!tool.notice || typeof tool.notice !== "object") bad("notice 必须是对象");
    if (!["bad", "warn", "info"].includes(tool.notice.kind || "warn")) bad("notice.kind 只能是 bad / warn / info");
    if (typeof tool.notice.text !== "string" || !tool.notice.text.trim()) bad("notice 必须声明非空 text");
  }
}

for (const tool of REGISTERED) checkToolContract(tool);

export const TOOLS = [...REGISTERED].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

// 界面可见工具：hidden: true 的工具仍留在 TOOLS 里（注册表、调度、已有数据与
// 直接 URL 照旧），只是不占导航、首页卡片、说明页清单与日志筛选栏。
// 返回新数组而不是在加载时拍一张快照 —— 测试夹具是运行时注入 TOOLS 的。
export function visibleTools(tools = TOOLS) {
  return tools.filter((tool) => !tool.hidden);
}

export function findTool(id) {
  const wanted = String(id ?? "");
  return TOOLS.find((tool) => tool.id === wanted) || null;
}
