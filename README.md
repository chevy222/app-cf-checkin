<div align="center">

# 🤖 app-cf-checkin 签到台

**跑在 Cloudflare Worker 上的离线自动签到台 · 部署一次后 cron 无人值守**

🔄 离线无人值守 · 🆓 免费运行 · 🔐 口令保护 + 凭据脱敏 · ♻️ 断点续跑不重复领取 · 🛠️ 支持 Qoder / Trae / WorkBuddy / 69 云 / 豆包工作 / MiniMax Code

<img src="https://img.shields.io/badge/Cloudflare-Worker-F38020?style=for-the-badge&logo=cloudflare&logoColor=white" />
<img src="https://img.shields.io/badge/Zero%20Runtime%20Deps-0%20package-A78BFA?style=for-the-badge" />
<img src="https://img.shields.io/badge/Single--file%20Deploy-worker.js-FFC75F?style=for-the-badge&logo=files&logoColor=white" />
<img src="https://img.shields.io/badge/License-MIT-F472B6?style=for-the-badge" />

</div>

<p align="center">
  <img src="docs/screenshot.png" alt="签到台界面" width="800" />
</p>

---

**给使用者**：部署与日常操作看本文档就够。
**给开发者**：架构、契约、加新工具的完整模版、预算与 KV 设计都在 [`设计方案.md`](设计方案.md)。

---

## 目录

- [部署](#部署)
- [界面导览](#界面导览)
- [凭据怎么取](#凭据怎么取)

---

## 部署

> 还没有 Cloudflare 账号？先去 [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) 注册一个，免费版就够用。

三种方式，选一种：

- **方式一 · 本地文件**：把打包好的单文件 JS 粘贴到 Cloudflare 面板，不用装 Node.js
- **方式二 · npx wrangler**：CLI 一条命令部署，自动同步 KV / cron / 配置（推荐）
- **方式三 · 本地跑**：`npm run dev`，仅用于开发调试

---

### 方式一 · 本地文件（面板粘贴）

适合不想装任何工具的人。把单文件 JS 粘贴到 Cloudflare 面板的 Worker 编辑器里，KV、cron、口令都在面板上手动配。

#### A. 从 Releases 下载 `worker.js`（推荐）

每个版本在 GitHub Releases 里附带打包好的单文件 **`worker.js`**，直接下载用。

1. **下载 `worker.js`**：打开 [Releases 页面](https://github.com/chevy222/app-cf-checkin/releases)，下载最新版的 `worker.js`。
2. **创建 Worker**：Cloudflare 面板 → Workers 和 Pages → 创建 → 命名（比如 `checkin`）→ 选「Hello World」模板 → 部署。
3. **粘贴代码**：进入刚创建的 Worker → 编辑代码 → 把默认内容全删，把 `worker.js` 的内容整个粘贴进去 → 保存并部署。
4. **绑定 KV**：Worker → 设置 → 绑定 → KV 命名空间 → 添加绑定 → 变量名填 `CHECKIN_KV`，命名空间选你创建的那个（没有就先去「存储和数据库 → KV」创建一个）。
5. **配 cron**：Worker → 设置 → 触发器 → Cron 触发器 → 添加 → `*/30 * * * *`。
6. **设口令**：Worker → 设置 → 变量和机密 → 添加机密 → 名称 `PASSWORD`，值填你想设的口令 → 加密保存。
7. **（可选）绑域名**：Worker 默认有一个 `*.workers.dev` 免费地址可以直接用；想用自己的域名就在 Worker → 设置 → 域名和路由 → 添加自定义域名。

完成后浏览器打开域名、输入口令即可。

#### B. 自己打包

改了 `src/` 源码、想用自己的版本：

```bash
git clone https://github.com/chevy222/app-cf-checkin.git
cd app-cf-checkin
npm install
npm run bundle
```

根目录会直接生成 `worker.js`，后续面板操作同上面 A 的第 2–7 步。

> 改了源码后重新跑一次 `npm run bundle`，根目录的 `worker.js` 会自动更新。

---

### 方式二 · npx wrangler（CLI 部署，推荐）

适合想一条命令部署、自动管理 KV / cron / 配置的人。需要本地装 [Node.js](https://nodejs.org)（LTS 即可）。

**第 0 步 · 拿到代码**：克隆或下载 ZIP 解压后，`cd app-cf-checkin` 进入项目目录，后续命令都在这里执行。

**第 1 步 · 装依赖**

```bash
npm install
```

**第 2 步 · 登录 Cloudflare**

```bash
npx wrangler login
```

会弹出浏览器让你授权，点 Allow 即可。

**第 3 步 · 建一个自己的 KV 存储，填进配置**

```bash
npx wrangler kv namespace create CHECKIN_KV
```

命令输出里有一行 `id = "…"`，用它**替换掉 `wrangler.toml` 里 `kv_namespaces`
段现有的那个 id** —— 那是原作者自己的命名空间，你的账号用不了，不换部署必失败。

**第 4 步 · 设访问口令**

```bash
npx wrangler secret put PASSWORD
```

回车后输入你想设的口令再回车。这是打开界面的钥匙，别用弱口令，
也**不要把它写进任何文件或贴给任何人**。

**第 5 步 · 部署**

```bash
npm run deploy
```

这个命令会先把页面底部的版本号重算成**当前北京时间**（格式 `yyyy-MM-dd:HHMM`，
比如 `2026-10-02:1447`）—— 版本号本身就是发布时刻，刷新页面看一眼就知道
有没有更新上。然后再执行部署。

**第 6 步 ·（可选）绑自己的域名**：在 Cloudflare 面板 → Workers 和 Pages → 你的 Worker → 设置 → 域名和路由 → 添加自定义域名。该域名需已托管在这个 Cloudflare 账号下。不绑的话直接用 Cloudflare 送的 `*.workers.dev` 免费域名即可。

浏览器打开、输入口令，按「新增账号」页左侧的教程把六家账号加进去，当天就能开始领。

---

### 方式三 · 本地跑（开发调试）

```bash
cp .dev.vars.example .dev.vars    # 然后把 PASSWORD 改成自己的
npm run dev
```

---

## 界面导览

所有页面都在口令闸后，页面里**没有一行 JavaScript**。

| 页面 | 作用 |
|---|---|
| 总览 | 工具卡片 + 每家的停用开关 + 最近 12 条运行流 |
| 工具管理 | 账号列表、红条、步骤色块、逐账号的「测试」「执行」「编辑」「删除」 |
| 工具配置 | 工具级配置（Qoder 的设备标识填在这里） |
| 新增 / 编辑账号 | 表单按每个工具需要的字段自动生成，左侧带取值的分步教程 |
| 运行日志 | 列表保留 30 天，可按工具筛选，点进去看步骤明细；每一步的「看请求 (N)」能展开这一步的**原始请求与响应**（凭据已掩掉，响应头不记） |
| 说明 | 状态词汇表与停用语义 |

### 12 个状态词

`成功领取` · `今日已领` · `正常` · `活动未开` · `待下发` · `等待中` · `部分完成` · `未开始`
· `限频` · `顺延` · `需重新登录` · `失败`

「部分完成」不是坏了 —— 那是"一轮没做完"，剩下的会自动顺延到下一轮接着做。

「待下发」和「等待中」都不用你动手，区别只在什么时候再看一眼：前者是上游**还没**
把奖励放出来（一小时后再看），后者是上游的事**还没走完**（比如猫猫正在路上）或
**这次没答上来**（上游抖动了一下），下一轮就再看。

### 「测试」与「执行」的区别（很容易搞混）

- **测试** = 只读登录态，不发领取。**但可能顺带续期并写回新凭据**，
  界面会如实提示"新凭据已写回"。这很正常，不是出错。
- **执行** = 真的去领。你点了就是要现在跑，所以它跳过时间闸，但不跳预算。

---

## 凭据怎么取

多数工具的凭据都在**本机的客户端上**取值，平台不参与 —— 这一点是安全设计的核心。
两个例外：69 云用的是网站登录邮箱和密码；豆包必须从浏览器 Network 里**整段复制 Cookie**
（它的账号标识字段是 HttpOnly，Application 面板看不到，精简过的 Cookie 会报「无法从该字段得出账号标识」）。
MiniMax Code 用官方设备码登录脚本换取 OAuth 令牌（`mmoat_` / `mmort_`，脚本见「新增账号」页教程），账号标识自己起固定代号。

下面每一段脚本都整段复制到 **PowerShell** 回车即可（Windows）。
**界面上也有同一份教程**（「新增账号」与「工具配置」页左侧）。

**令牌到期时间一律不用填** —— 平台从令牌自己解出来。

| 工具 | 令牌从哪来 | 设备标识从哪来 |
|---|---|---|
| Qoder | 脚本解密客户端的登录凭据文件 | 脚本跑客户端自带的 `runtime-info.exe` |
| Trae | 登录后浏览器跳到的那条 `127.0.0.1` 地址（页面打不开是**正常的**），脚本从里面解析 | 客户端 `storage.json` 里的 8–20 位数字 |
| WorkBuddy | 官方短信登录接口换明文 Token | 无（uid 平台自己解） |
| 69 云 | 机场网站的登录邮箱和密码 | 无（uid 就是邮箱） |
| 豆包工作 | 浏览器 Network → 请求头里的整段 Cookie（无自动续期） | 无（Cookie 里解 `multi_sids` / `LARK_SUITE_ACCESS_TOKEN`） |
| MiniMax Code | 设备码登录脚本打印的 Access Token / Refresh Token（自动续期） | 无（令牌不是 JWT，uid 手填固定代号） |

### Qoder

Qoder 服务端要求请求带一整套设备头才下发每日活动，**缺了它们（尤其是
`Cosy-ClientType: 10`）活动列表会直接返回空**。云端跑不了 Windows exe，
所以要在装过 Qoder 客户端的机器上取一次。

**第 1 步**：设安装目录，就是包含 `Qoder CN.exe` 的那个文件夹：

```powershell
$qoderRoot = "D:\Program\Qoder CN"
```

**第 2 步**：整段复制回车。它会跑客户端自带的 `runtime-info.exe` 取设备标识，
并用 DPAPI 解密登录凭据：

```powershell
& {
if (-not $qoderRoot) { throw "请先执行 `$qoderRoot = `"你的Qoder安装目录`" 设置路径" }

# 解密辅助（DPAPI 取密钥；AES-GCM 解密：7.x 用系统 AesGcm，5.1 用 bcrypt.dll）
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Dpapi {
    [StructLayout(LayoutKind.Sequential)] struct BLOB { public int cb; public IntPtr pb; }
    [DllImport("crypt32.dll", SetLastError=true)] static extern bool CryptUnprotectData(ref BLOB i, IntPtr d, IntPtr e, IntPtr r, IntPtr p, int f, ref BLOB o);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr m);
    public static byte[] Unprotect(byte[] data) {
        var bi = new BLOB { cb = data.Length, pb = Marshal.AllocHGlobal(data.Length) };
        Marshal.Copy(data, 0, bi.pb, data.Length);
        var bo = new BLOB();
        if (!CryptUnprotectData(ref bi, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 1, ref bo)) {
            Marshal.FreeHGlobal(bi.pb); throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }
        Marshal.FreeHGlobal(bi.pb);
        var r = new byte[bo.cb]; Marshal.Copy(bo.pb, r, 0, bo.cb); LocalFree(bo.pb); return r;
    }
}
public class BcryptGcm {
    // PowerShell 5.1 跑在 .NET Framework 上，没有 System.Security.Cryptography.AesGcm，用 Windows 自带的 bcrypt.dll（CNG）兜底
    // BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO
    [StructLayout(LayoutKind.Sequential)] struct Info {
        public int cbSize; public int dwInfoVersion;
        public IntPtr pbNonce; public int cbNonce;
        public IntPtr pbAuthData; public int cbAuthData;
        public IntPtr pbTag; public int cbTag;
        public IntPtr pbMacContext; public int cbMacContext;
        public int cbAAD; public long cbData; public int dwFlags;
    }
    [DllImport("bcrypt.dll", CharSet=CharSet.Unicode)] static extern int BCryptOpenAlgorithmProvider(out IntPtr h, string alg, string impl, int flags);
    [DllImport("bcrypt.dll", CharSet=CharSet.Unicode)] static extern int BCryptSetProperty(IntPtr h, string prop, byte[] v, int n, int flags);
    [DllImport("bcrypt.dll")] static extern int BCryptGenerateSymmetricKey(IntPtr hAlg, out IntPtr hKey, IntPtr obj, int objLen, byte[] secret, int secretLen, int flags);
    [DllImport("bcrypt.dll")] static extern int BCryptDecrypt(IntPtr hKey, byte[] input, int inputLen, ref Info info, byte[] iv, int ivLen, byte[] output, int outputLen, out int done, int flags);
    [DllImport("bcrypt.dll")] static extern int BCryptDestroyKey(IntPtr hKey);
    [DllImport("bcrypt.dll")] static extern int BCryptCloseAlgorithmProvider(IntPtr h, int flags);
    public static void Decrypt(byte[] key, byte[] nonce, byte[] ct, byte[] tag, byte[] pt) {
        IntPtr hAlg, hKey;
        Chk(BCryptOpenAlgorithmProvider(out hAlg, "AES", null, 0), "open");
        try {
            byte[] mode = System.Text.Encoding.Unicode.GetBytes("ChainingModeGCM\0");
            Chk(BCryptSetProperty(hAlg, "ChainingMode", mode, mode.Length, 0), "gcm");
            Chk(BCryptGenerateSymmetricKey(hAlg, out hKey, IntPtr.Zero, 0, key, key.Length, 0), "key");
            try {
                IntPtr pN = Marshal.AllocHGlobal(nonce.Length), pT = Marshal.AllocHGlobal(tag.Length);
                try {
                    Marshal.Copy(nonce, 0, pN, nonce.Length);
                    Marshal.Copy(tag, 0, pT, tag.Length);
                    var inf = new Info();
                    inf.cbSize = Marshal.SizeOf(typeof(Info));
                    inf.dwInfoVersion = 1;
                    inf.pbNonce = pN; inf.cbNonce = nonce.Length;
                    inf.pbTag = pT; inf.cbTag = tag.Length;
                    int done;
                    Chk(BCryptDecrypt(hKey, ct, ct.Length, ref inf, null, 0, pt, pt.Length, out done, 0), "decrypt");
                    if (done != pt.Length) throw new Exception("bcrypt plaintext length mismatch");
                } finally { Marshal.FreeHGlobal(pN); Marshal.FreeHGlobal(pT); }
            } finally { BCryptDestroyKey(hKey); }
        } finally { BCryptCloseAlgorithmProvider(hAlg, 0); }
    }
    static void Chk(int status, string what) {
        if (status != 0) throw new Exception("bcrypt " + what + " failed: 0x" + status.ToString("X8"));
    }
}
"@

$dataDir = Join-Path $env:APPDATA "com.qodercn.app.stable"

# 1. runtime-info.exe（设备标识）
$umidExe = Join-Path $qoderRoot "resources\umid\runtime-info.exe"
if (-not (Test-Path $umidExe)) { throw "找不到 $umidExe，请检查 `$qoderRoot 是否正确" }
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $umidExe; $psi.Arguments = "--account-stdin"
$psi.UseShellExecute = $false; $psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
$p = [System.Diagnostics.Process]::Start($psi)
$p.StandardInput.Close() | Out-Null
$out = $p.StandardOutput.ReadToEnd()
$p.WaitForExit(40000) | Out-Null
$ri = ($out -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 1) | ConvertFrom-Json

# 2. 版本号
$cosyVersion = ""
$mf = Join-Path $qoderRoot "resources\build-manifest.json"
if (Test-Path $mf) { try { $cosyVersion = [string]((Get-Content $mf -Raw | ConvertFrom-Json).productVersion) } catch {} }

# 3. machine-id
$cosyMachineId = ""
$midFile = Join-Path $dataDir "auth.machine-id"
if (Test-Path $midFile) { $cosyMachineId = (Get-Content $midFile -Raw).Trim() }

# 4. 架构
$arch = if ($env:PROCESSOR_ARCHITECTURE -match "ARM|arm64|aarch64") { "aarch64" } else { "x86_64" }

# 5. Token 解密（DPAPI + AES-256-GCM）
$sess = $null
$tokenNote = ""
$authFile = Join-Path $dataDir "auth.v1.dat"
$stateFile = Join-Path $dataDir "Local State"
if ((Test-Path $authFile) -and (Test-Path $stateFile)) {
    try {
        $raw = [IO.File]::ReadAllBytes($authFile)
        if ($raw.Length -ge 60 -and [Text.Encoding]::ASCII.GetString($raw, 0, 3) -eq "v10") {
            $st = Get-Content $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $ek = [Convert]::FromBase64String($st.os_crypt.encrypted_key)
            $key = [Dpapi]::Unprotect($ek[5..($ek.Length - 1)])
            $nonce = $raw[3..14]; $ct = $raw[15..($raw.Length - 17)]; $tag = $raw[($raw.Length - 16)..($raw.Length - 1)]
            $pt = New-Object byte[] $ct.Length
            if ($PSVersionTable.PSVersion.Major -ge 7) {
                $gcm = [System.Security.Cryptography.AesGcm]::new($key)
                $gcm.Decrypt($nonce, $ct, $tag, $pt)
            } else {
                [BcryptGcm]::Decrypt($key, $nonce, $ct, $tag, $pt)
            }
            $sess = [Text.Encoding]::UTF8.GetString($pt) | ConvertFrom-Json
        }
    } catch { $tokenNote = "Token 解密出错：$($_.Exception.Message)" }
} else {
    $tokenNote = "找不到 $dataDir\auth.v1.dat 或 Local State，Qoder 桌面端登录过吗？"
}

# === 输出设备标识 ===
Write-Host ""
Write-Host "====== 设备标识（填到「工具配置」）======" -ForegroundColor Green
Write-Host "COSY_CLIENT_TYPE      = 10"
Write-Host "COSY_MACHINE_OS       = ${arch}_windows"
Write-Host "COSY_MACHINE_HOSTNAME = $env:COMPUTERNAME"
if ($cosyVersion)     { Write-Host "COSY_VERSION          = $cosyVersion" }
if ($cosyMachineId)   { Write-Host "COSY_MACHINE_ID       = $cosyMachineId" }
if ($ri.machineToken) { Write-Host "COSY_MACHINE_TOKEN    = $($ri.machineToken)" }
if ($ri.machineCode)  { Write-Host "COSY_MACHINE_CODE     = $($ri.machineCode)" }
if ($ri.machineType)  { Write-Host "COSY_MACHINE_TYPE     = $($ri.machineType)" }
Write-Host "=============================================" -ForegroundColor Green

# === 输出 Token ===
if ($sess -and $sess.token) {
    Write-Host ""
    Write-Host "====== 登录凭据（填到「新增账号」）======" -ForegroundColor Cyan
    Write-Host "已读取：com.qodercn.app.stable（有效期至 $($sess.expiresAt)）"
    Write-Host "TOKEN:$($sess.token)"
    Write-Host "REFRESH:$($sess.refreshToken)"
    Write-Host "=========================================" -ForegroundColor Cyan
} else {
    Write-Host ""
    Write-Host "（Token 未提取到——$tokenNote）" -ForegroundColor Yellow
    Write-Host "设备标识已正常输出，不影响签到配置。" -ForegroundColor Yellow
}
}
```

**第 3 步**：两段输出分别填到对应位置 ——

- **设备标识**（8 个 `COSY_*`）填到「工具配置」页
- **`TOKEN:` / `REFRESH:`** 两行填到「新增账号」的表单里

> 若 `TOKEN:` 那行**不是** `eyJ` 开头的长串，而是 `dt--` 开头的短串（新版客户端
> 给的是设备令牌），表单里会多一个「账号标识」栏：给它起个固定代号（如 `main`）
> 填上即可，建号后不要再改。

⚠️ **设备标识可能会过期**。如果它是长期有效的，配一次即可；如果过期了，活动列表会突然变空，届时重跑第 2 步更新「工具配置」即可。

### Trae

**第 1 步 · 打开登录链接**。新增账号页的教程第 1 步就是一个「打开 Trae 登录页」按钮，点它即可 ——
链接由页面现生成，每次打开都是新的（`login_trace_id` / `machine_id` / `device_id` 三个随机串每次都换）。

不方便用页面的话，把这行粘到 PowerShell 回车（三个随机串换成任意值即可，形状照抄）：

```powershell
Start-Process "https://www.trae.cn/authorization?login_version=1&auth_from=trae&login_channel=native_ide&plugin_version=2.3.87416&auth_type=local&client_id=ono9krqynydwx5&redirect=0&login_trace_id=57f25c40-c5a8-42fc-819e-746d7f0d9927&auth_callback_url=http%3A%2F%2F127.0.0.1%3A18080%2Fauthorize&machine_id=a6866e33210ff941cc9f8bc43ef93b110a6fb0033facc44bbcf6b8cc3d89d058&device_id=6021483269626041&x_device_id=6021483269626041&x_machine_id=a6866e33210ff941cc9f8bc43ef93b110a6fb0033facc44bbcf6b8cc3d89d058&x_device_brand=PC&x_device_type=windows&x_os_version=Windows%2011%20Pro&x_env=&x_app_version=3.3.104&x_app_type=stable&channel_name=common"
```

> 这条链接是 Trae 的登录页（一个网页）。其中 `auth_callback_url` 只能是
> `http://127.0.0.1:<端口>/authorize` 这一个形状 —— 登录页只认它，https 与 `localhost` 都会被拒成
> 「登录失败」。所以凭据一定要经过本机这一跳，回不到站点上，第 2 步的手工复制省不掉。

**第 2 步 · 登录，然后复制那条打不开的地址**。用手机号 + 验证码登录。登录成功后浏览器会跳到 `http://127.0.0.1:18080/authorize?...`
开头的页面，显示「无法访问此网站」—— **这是正常的**，本机没有服务在监听。

在地址栏 `Ctrl+A` → `Ctrl+C`（macOS `Cmd+A` → `Cmd+C`），把这一整条完整 URL 复制下来。
它很长，带 `refreshToken=...` 等参数；在浏览器里复制不会被截断。

**第 3 步 · 运行脚本：解析令牌 + 自动取设备号**。把脚本里 `$cb = "…"` 那行的引号内换成你刚复制的那条完整 URL，整段回车。先从回调 URL 里解析出两个令牌，再从本地客户端的 `storage.json` 里读出 Aha 设备号，一次输出三个值：

```powershell
& {
# 1. 把下面引号内换成你复制的整条 127.0.0.1 开头的 URL，解析出两个令牌
$cb = "粘贴你复制的整条 127.0.0.1 开头的 URL"

# 与服务端同一套解析：只做一次 %XX 解码，不做 '+' → 空格转换
# （searchParams.get 会把字面量 '+' 解成空格，令牌里含 '+' 会被悄悄破坏）
$u = [Uri]$cb.Trim()
# 查询串与 # 后的片段都试（有的浏览器把参数放 hash 里），.Query / .Fragment 自带 ? 与 # 前缀
$raw = ($u.Query.TrimStart('?') + $u.Fragment.TrimStart('#'))
function Q($n) {
  # 这里必须用双引号：$n 要插值。(?:^|&) 里的 $ 后面跟的是 ^ ，不会被当成 $& 转义
  $m = [regex]::Match($raw, "(?:^|&)$n=([^&]*)")
  if (-not $m.Success) { return "" }
  try { return [Uri]::UnescapeDataString($m.Groups[1].Value) } catch { return $m.Groups[1].Value }
}
function J($v) {
  if (-not $v) { return $null }
  foreach ($t in @($v, [Uri]::UnescapeDataString($v))) {
    try { $o = $t | ConvertFrom-Json; if ($o) { return $o } } catch {}
  }
  return $null
}
$jwt = J (Q "userJwt")
$rt  = Q "refreshToken"
if (-not $rt -and $jwt) { $rt = $jwt.RefreshToken }

# 2. 从本地客户端的 storage.json 取 Aha 设备号（8-20 位数字）
$deviceId = ""
$paths = @(
  "$env:APPDATA\TRAE SOLO CN\User\globalStorage\storage.json",
  "$env:APPDATA\Trae CN\User\globalStorage\storage.json",
  "$env:APPDATA\Trae\User\globalStorage\storage.json"
)
foreach ($p in $paths) {
  if (Test-Path $p) {
    $m = Select-String -Path $p -Pattern 'iCubeAuthInfo://icube-dc:(\d{8,20})' -AllMatches |
      ForEach-Object { $_.Matches } | Select-Object -First 1
    if ($m) { $deviceId = $m.Groups[1].Value; break }
  }
}

Write-Host ""
Write-Host "====== 填到「新增账号」======" -ForegroundColor Cyan
Write-Host "Aha 设备号  : $deviceId"
Write-Host "Access Token : $($jwt.Token)"
Write-Host "Refresh Token: $rt"
Write-Host "=================================" -ForegroundColor Cyan
if (-not $deviceId) { Write-Host "（没找到设备号——确认装过 Trae 客户端并登录过）" -ForegroundColor Yellow }
if (-not $rt) { Write-Host "（回调里没有 refreshToken —— 请确认整条 URL 都复制了）" -ForegroundColor Yellow }
}
```

**第 4 步**：把输出的三个值填到「新增账号」对应字段。ClientID 与客户端版本已内置，无需额外配置。

⚠️ **设备号必须是真实的。** 签到风控按它判定，随手编一个（哪怕 8–20 位格式看着对）
会每天稳定返回「服务器繁忙」—— 看着像限频，其实是设备号错了。

### WorkBuddy

凭据在本机拿，不经过 Cloudflare。

**旧版方式（info 文件未加密时，可跳过）**

凭据文件路径（Windows）：`%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info`

如果你的 WorkBuddy 桌面端版本较旧，文件中 `accessToken` / `refreshToken` 仍是纯字符串（而非 `{"$wbEncrypted":1,"envelope":"..."}` 对象），可以直接复制这两个值填进表单，无需发短信。新版桌面端已加密，此方式不适用，走下面的短信登录。

**第 1 步 · 发验证码**。把 `13800000000` 换成你的手机号，返回 `code: 0` 即发送成功：

```powershell
Invoke-RestMethod -Uri "https://www.workbuddy.cn/v2/plugin/login/send-sms" `
  -Method Post -ContentType "application/json" -Body '{"phone":"13800000000"}'
```

**第 2 步 · 用验证码换 Token**。把手机号和 `123456` 换成实际收到的验证码
（有效期约 5 分钟）：

```powershell
& {
$r = Invoke-RestMethod -Uri "https://www.workbuddy.cn/v2/plugin/login/token" `
  -Method Post -ContentType "application/json" `
  -Body '{"login_method":"phone","phone":"13800000000","sms_code":"123456"}'

Write-Host ""
Write-Host "====== 填到「新增账号」======" -ForegroundColor Cyan
Write-Host "Access Token : $($r.data.accessToken)"
Write-Host "Refresh Token: $($r.data.refreshToken)"
Write-Host "=================================" -ForegroundColor Cyan
}
```

**第 3 步**：两个令牌填进表单就行，到期时间平台会自动从 `exp` 解出来。多账号时每个号都要走一遍。

⚠️ **开盲盒每调一次服务端就扣 10 点能量**，所以平台每轮会自动限制次数。
如果你看到「已开 N 个」比预期多，说明取到的可用次数变了，值得看一眼。

### 69 云

69 云是 SSPanel 架构的机场，签到凭据就是网站的登录邮箱和密码——不需要抓包、不需要客户端，能登录网页就能签到。签到台会自动保存登录后的 Cookie，失效时用邮箱密码重新登录，不需要手动维护。

**第 1 步 · 确认能登录官网**。在浏览器里打开 <https://69yun69.com>，用你的邮箱密码登录，能进到用户中心就说明凭据有效。

**第 2 步 ·（可选）用 PowerShell 验证登录接口**。把 `your@email.com` 和 `your_password` 换成你自己的，输出「登录成功」就说明凭据正确：

```powershell
& {
  $email = "your@email.com"
  $pass  = "your_password"
  $body = @{ email = $email; passwd = $pass; remember_me = "on"; code = "" } | ConvertTo-Json
  try {
    $r = Invoke-RestMethod -Uri "https://69yun69.com/auth/login" `
      -Method Post -ContentType "application/json" -Body $body
    if ($r.ret -eq 1) {
      Write-Host "登录成功！把邮箱和密码填进签到台即可" -ForegroundColor Green
    } else {
      Write-Host "登录失败: $($r.msg)" -ForegroundColor Red
    }
  } catch {
    Write-Host "请求失败: $_" -ForegroundColor Red
  }
}
```

**第 3 步 · 填到表单**。邮箱填进「邮箱」栏，密码填进「密码」栏。「会话 Cookie」那一栏留空就行——签到台第一次签到时会自动登录并保存。

> Cookie 自动管理：第一次签到时如果没有 Cookie，会自动走登录流程并保存；之后每次直接用 Cookie，失效时自动重新登录。

### 豆包工作

豆包只认 Cookie，**没有 refresh_token 自动续期**：`LARK_SUITE_ACCESS_TOKEN` 约 5–6 天过期，过期只能重抓。
只支持个人账号，飞书企业号领不到。

**第 1 步 · 登录并复制整段 Cookie**。打开 <https://www.doubao.com> 登录，F12 → Network → 刷新页面 →
点任意一条 `doubao.com` 请求 → Request Headers 里的 `Cookie` **整段复制**。不要手工删字段：
账号标识（`multi_sids` / `LARK_SUITE_ACCESS_TOKEN`）就在里面，删了会报「无法从该字段得出账号标识」。

**第 2 步 ·（可选）在本机验证**。输出「Cookie 有效」就说明能解出账号标识：

```powershell
& {
  $cookie = @'
粘贴整段 Cookie（带 cookie: 前缀、带换行都行）
'@
  $flat = (($cookie -replace "`r`n", " ") -replace "`n", " ") -replace "cookie:", ""
  $sid = [regex]::Match($flat, "multi_sids=([^;]+)").Groups[1].Value
  $uid = ($sid -split ":")[0]
  if ($uid -match "^\d{5,}$") {
    Write-Host "Cookie 有效，账号标识 $uid" -ForegroundColor Green
  } else {
    Write-Host "multi_sids 里没有数字 uid，检查是否复制了整段" -ForegroundColor Red
  }
}
```

**第 3 步 · 填到表单**。粘进「网页 Cookie（整段）」，其余保持默认即可 —— 工具配置不用先点「保存」，代码里对两项都有默认值，直接「测试 / 执行」就行。

> 每日 200 额度，周一 400；赠送额度 30 天有效，漏领不补。
> 签到是否成功只看上游返回的 `checked_in: true` —— 接口回 `code: 0` 但没这个字段时，签到台会报「等待」而不是「成功」。
>
> 「测试」按钮会发一次只读 `detail` 请求：能读出今日是否已签、连续几天、累计多少额度；不触发签到，也不写运行日志。

> `detail` 回 `campaign not found` 时，先确认「活动组代码」是 `pc_incentive_task_mvp_v3`、身份是「客户端（aid=1044603）」；
> detail 失败不会挡住签到，真正的换季以 `checkin` 回 `code:2` 为准。

### MiniMax Code

凭据是 OAuth 令牌（Access Token 以 `mmoat_` 开头、Refresh Token 以 `mmort_` 开头），不是 Cookie 也不是 JWT；没有验证码。业务接口会自动带上网关要求的 `x-timestamp` / `x-signature`，无需额外配置。
令牌解不出账号标识与到期时间：账号标识自己起一个固定代号（如 `main`），到期时间由首次运行 /「测试」续期时按 `expires_in` 写回。

**第 1 步 · 跑设备码登录脚本**（Node 18+）。「新增账号」页左侧教程里有整段可复制的 `minimax-login.mjs`：运行后打开它打印的授权链接、登录 MiniMax 账号并确认，终端会打印 `Access Token` 与 `Refresh Token`。

**第 2 步 · 填到表单**。两枚令牌分别粘进「Access Token」「Refresh Token」，「账号标识」自定代号；「签到时区」已预填 `Asia/Shanghai`，不在中国时区才要改（留空也回落到它）。

> 每日签到 400 积分，连续第 4、7 天各 1000，一周累计 4000，积分自到账起 30 天有效。
> 面板里的 `points` 已含 `bonus_points`，签到台按总数记账、不重复相加；今日已签判据是 `is_today && status === 3`。
> Refresh Token 每用一次就换新串，续期时内核当场写回：同一账号别在多处同时刷新（比如 DSH 插件），撞上了重新跑一次脚本取新票即可。
