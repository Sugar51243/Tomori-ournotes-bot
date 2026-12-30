# Tomori偷摸零平台

《BanG Dream! Our Notes》的资讯查询与玩家社区网站。数据来自仓库根目录的 Tomori bot（与 QQ 机器人共用同一批数据源），本目录是**独立于 bot 的前后端项目**，自带依赖与进程，也不进 bot 的 git 仓库。

## 项目结构

```
web/
├── server/          # 独立 Node 进程(Express + TypeScript), 默认 127.0.0.1:3003
│   └── src/
│       ├── app.ts / index.ts     # 装配与启动
│       ├── config.ts             # 全部 WEB_ 开头的环境变量
│       ├── auth/                 # scrypt 密码、JWT、权限中间件、首个管理员种子
│       ├── db/                   # MySQL(自己的库) / MongoDB(与 bot 共库) / 建表脚本
│       ├── upstream/             # bot 代理客户端(路径白名单) + 上游公告 JSON
│       ├── services/             # 业务逻辑
│       └── routes/               # 按版块拆的路由
└── client/          # Vue 3 + Vite 前端
    └── src/
        ├── router/               # 路由表 + 侧边栏导航结构(nav.ts 加一项即可)
        ├── stores/               # 登录态 / 界面 / 提示条
        ├── api/                  # 按版块拆的接口封装
        ├── components/           # 布局、通用控件、图表、社区组件
        └── views/                # 页面, 按版块分目录
```

## 数据来源

游戏数据以 **bdon.moe**（含其子域 metadata / assets / api / storage）为主源，**haneoka.org** 为备用源
（活动 / 曲榜排行、玩家查询与乐曲分析，与 bdon 同批数据；bot 侧由上游回退链自动切换，只接发行数据集、不接超前内容）。
各数据页页脚、鸣谢页（`/credits`）与 bot 出图都会标注实际供数的来源。

| 内容 | 来源 | 说明 |
| --- | --- | --- |
| 查询（歌曲/谱面/卡片/角色/活动/卡池/账号/贴纸） | **HTTP 代理到 bot** | 浏览器不直连 bot：它没有 CORS，且默认只听 127.0.0.1。动态数据的**来源优先级由 bot 的回退链决定**——查玩家默认优先 haneoka.org（bot 的 `PLAYER_SOURCE`），活动/曲榜同理走 bot 的 `DATA_SOURCE → BACKUP_SOURCE` 链 |
| 主数据 / 谱面文件与素材 | 上游 `metadata.bdon.moe` / `storage-next.bdon.moe`（`moenotes-assets/current/`） | 服务端与浏览器直取（见 `WEB_META_BASE` / `WEB_ASSET_BASE` / `VITE_ASSET_BASE`） |
| 游戏公告 | 上游 `api.bdon.moe` 的公开 JSON | 直取结构化数据渲染 HTML，比展示图片更好用 |
| 榜线 | **数据库 API 读 bot 的 MySQL 表** | 拿原始数值画交互图，而不是显示渲染好的图片；采样点的 `origin` 字段给出实际供数源，页面页脚如实展示 |
| 组卡器效率 / 活动数据 | **HTTP 代理到 bot**（`/chartEfficiency` / `/eventDeckContext`） | 效率模型走 bot 的回退链；降级数据（缺技能权重）时 bot 拒绝提供，组卡器不可用 |
| 组卡器「挑战·最大出分」的逐键计分套件 | 上游 `metadata.bdon.moe` 主数据表 + `storage-next.bdon.moe` 的 chart-site 谱面（服务端裁成小 JSON 下发，`/live-score-kit`，手动 gzip） | 计分常数（MasterLiveSettings/NoteParameter/JudgementParameter/ComboScoreBonus）、技能与条件目录、官方谱面逐键数据（挑战曲 × **EZ/NM/HD/EX 四难度**，逐张求最优队）；与 bot 的 `/chartEfficiency` 无关，某张谱面拿不到就那（曲 × 难度）不出行 |
| 精确组卡模式（ournotes-deck WASM） | 引擎：StarMoe-org/ournotes-deck 构建的 WASM 随前端产物自带（`client/src/deck/ournotes/`）；数据：上游 `storage-next.bdon.moe` 的 `current/music/{语言}/`（music-data 的 replay manifest / deck-data，服务端代理 `/deck-runtime` `/deck-file`）+ `metadata.bdon.moe` 实时主数据 overlay（`/deck-master`）+ `storage-next.bdon.moe` 的 chart-site 谱面补齐新曲（`/deck-charts`） | 在浏览器专用 Worker 里跑精确 Top-K 搜索与整场演出模拟：综合力 / 跳过 / 自由 / Mission / Battle / Arena / 挑战 / 试炼演出，全部指标（分数、目标分、封顶分、分数与生命、活动点数、挑战点数、活动道具、组合指标）、期望/最大聚合、激奏名次与 JUST 窗口、跨曲搜索与团队养成评估。账号记录在浏览器里换算成 `ournotes.account/1`（等级→经验阈值）；数据只在页面会话内使用（服务端 no-store） |
| 反向：bot 查账号包 / 绑定码 | **`/api/bot/*`**（共享令牌 `WEB_BOT_TOKEN` ↔ bot 的 `WEB_PLATFORM_TOKEN`） | QQ 机器人按玩家 ID 查账号包、兑换绑定码；可见性规则与公开页完全一致（隐藏分类对 bot 也 404，含绑定本人）。绑定码在「我的账号」的每条记录上生成（需先填该账号的**玩家 ID**），一次性、15 分钟有效 |
| 交友 / 车站 | **数据库 API（MongoDB）** | 与 bot 同库同集合，两边数据互通（网页名片带账号头像，机器人的交友列表图也用同一张）；本站不持有 Mongo 凭据 |
| 论坛 / 网页公告 / 账号 / 聊天记录 | **数据库 API（自己的 MySQL 库）** | 库名默认 `tomori_web`，由数据库 API 建表维护 |
| 网页使用统计 | **浏览器上报 + 服务端计数 → 数据库 API（自己的 MySQL 库）** | 页面访问在路由切换时上报路由名，接口请求由服务端按 `/api` 路径归类；进程内按小时累加，每 10 秒批量写入 `web_usage_hourly`（不存原始访问日志、不记 IP）。仅超级管理员可在「管理后台 → 网页数据」查看折线图与分项数字 |
| 自制谱 | **数据库 API（自己的 MySQL 库）** + 上游素材 | 谱面原样存库；播放清单由服务端合成，共享素材由**浏览器直连上游 CDN**（`VITE_ASSET_BASE` / `WEB_ASSET_BASE`） |

## 部署

### 1. 前置条件

- Node.js >= 20
- 已部署「数据库 API」（`database/` 项目）—— **MySQL / MongoDB 连接与建表都由它持有**，本站不需要数据库凭据

### 2. 准备数据库

建库、建表、迁移与种子全部由数据库 API 在其启动时自动完成（幂等，失败每 30 秒重试）。
它需要能连接 MySQL 与 MongoDB，具体连接信息见 `database/README.md`。本站只需要数据库 API 的地址与令牌。

### 3. 配置

```bash
cd server
cp .env.example .env
```

必须改的三项：

- **`WEB_JWT_SECRET`** —— 登录令牌的签名密钥，自己生成一串随机值：
  ```bash
  node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
  ```
- **`WEB_SUPERADMIN_USERNAME` / `WEB_SUPERADMIN_PASSWORD`** —— 首个高级管理员。**只在库里还没有任何高级管理员时生效**，创建过一次后就不再理会（不会每次重启重置你的密码）。密码要求 8~128 位、含字母和数字、不含用户名。
- **`WEB_DB_API_URL` / `WEB_DB_API_TOKEN`** —— 数据库 API 的地址与本站专用令牌（令牌与 `database/` 的 `.env` 里 `DB_API_TOKENS` 的 `web=` 那段同值）。

其余各项在 `.env.example` 里都有注释说明。

可选：**StarMoe 云存档导入** —— 在 <https://bdon.moe/open-platform> 创建一个应用，把拿到的 Client ID 与
Secret 填进 `WEB_STARMOE_OPEN_CLIENT_ID` / `WEB_STARMOE_OPEN_CLIENT_SECRET` 并重启，导入页就会出现
「StarMoe 云存档」模式（用户需先在 StarMoe 账号页授权自己的存档）。两项都留空则完全不显示该入口。

前端还有一个可选项（`cd client && cp .env.example .env`）：**`VITE_ASSET_BASE`** —— 上游素材站基址，默认 `https://storage-next.bdon.moe/moenotes-assets/current`（2026-12-27 由旧 `assets.bdon.moe` 迁来）。谱面包（一张谱约 40 MB 的共享素材）、音效、音符皮肤都由浏览器**直连**这台站点，不再经本站服务器中转，所以它要与服务端的 `WEB_ASSET_BASE` 指向同一处。注意它是**构建期**注入的常量：改完必须重新 `npm run build`（服务端改 `WEB_ASSET_BASE` 则要重启进程，清单有 30 分钟内存缓存）。

### 4. 运行

```bash
# 开发(两个终端)
cd server && npm install && npm run dev     # 后端 :3003
cd client && npm install && npm run dev     # 前端 :5173  ← 浏览器访问这个

# 生产(构建前端后由后端一并托管, 同源)
cd client && npm run build
cd ../server && npm install && npm run build && npm start
```

Windows 下也可以用 `dev.bat`（开发）与 `start.bat`（生产，自动构建）。

## 部署镜像（`web/output/`）

打包上传到服务器时用 `npm run mirror` —— 把整个 web 项目镜像一份到 `web/output/`（已加入 `.gitignore`）：

```bash
npm run mirror                  # 纯净镜像：源码 + 配置 + .env.example，不带真密钥
npm run mirror -- --with-env    # 连 server/.env 一起带上（直接部署用）
npm run mirror -- --dry         # 只列出会复制/跳过什么
npm run mirror -- --out D:/deploy/web
```

- **带**：`client/`、`server/`（含 `assets/sonolus-defaults/`、`scripts/`）、`README.md`、`package.json`、`dev.bat`/`start.bat`、`.env.example`；
- **不带**：`node_modules/`、`dist/`、`data/`（谱面/master 缓存、Sonolus 引擎包、上传音频）、`.git/`、日志、`.env`（除非 `--with-env`）。

镜像目录里照常跑：`npm run install:all` → `cp server/.env.example server/.env` 填配置 → `npm run build && npm start`。
`data/` 首次运行会自动生成；想用本地引擎包的话，在目标机上再执行一次 `npm run sonolus:build-engine`。

## 公网部署

服务默认只监听 `127.0.0.1`。对外公开时，**推荐前面挂 nginx / Caddy 终止 TLS 并反代**，而不是直接把 `WEB_LOCATION` 改成 `0.0.0.0`：

```nginx
server {
    listen 443 ssl http2;
    server_name your.domain;

    location / {
        proxy_pass http://127.0.0.1:3003;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 90s;   # 出图可能比较慢
    }
}
```

挂上反代后，`.env` 里要相应调整：

```ini
WEB_TRUST_PROXY=1                                # 否则限流会把所有用户当成同一个人
WEB_COOKIE_SECURE=true                           # HTTPS 下必须开
WEB_PUBLIC_ORIGIN=https://your.domain            # CSRF 校验用, 填站点正式地址
WEB_BOT_TIMEOUT_MS=85000                         # bot 首次冷缓存出图慢; 略小于 nginx 的 90s
```

> **bot 的端口（默认 3002）绝对不要映射到公网。** 它没有任何访问鉴权，`/friend/delete` 之类只要自报一个 QQ 号就能删别人的记录。web/server 是唯一的公网入口，且只转发白名单内的路径。

### 自带 https 监听（可选）

不想挂反代也可以让本进程自己上 https：配齐 `WEB_HTTPS_PORT` + `WEB_SSL_CERT` + `WEB_SSL_KEY`，
就会**同时监听两个端口**（http 走 `WEB_PORT`，https 走 `WEB_HTTPS_PORT`），同一套站点、同一进程：

```ini
WEB_PORT=3003            # 之后手动改成 80
WEB_HTTPS_PORT=3443      # 之后手动改成 443（绑 80/443 一般要管理员/root）
WEB_SSL_CERT=./data/ssl/cert.pem
WEB_SSL_KEY=./data/ssl/key.pem
```

- 证书是 PEM：`cert` 放**证书链**（服务器证书 + 中间证书），`key` 放私钥；只读一次，改完重启进程生效。
- 没有正式证书就先自签一张跑通流程（浏览器会警告不受信任，正常）：
  `openssl req -x509 -newkey rsa:2048 -nodes -days 365 -keyout key.pem -out cert.pem -subj "//CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"`
  —— `//CN=` 的双斜杠是给 Git Bash 的（它会把单个 `/CN` 当路径转换），cmd/PowerShell 里两种写法都行。
- **证书读不到 / 端口绑不上（443 没权限、被占用）只会少一个 https 监听，http 照常跑**，日志里会说明原因；
  「https 是否可用」以**真的在听**为准，不会把用户引导到一个没人监听的地址上。
- **证书过期 / 还没生效就不会把 http 引到 https**（否则等于把用户引到浏览器的 `ERR_CERT_DATE_INVALID` 警告墙）。
  有效性按**当前时间**算：进程跑着的时候跨过有效期，下一跳就自动停；状态可在 `/api/health` 的
  `config.httpsProbe.local.cert` 看到（`ok` / `expiring` / `expired` / `not-yet-valid`）。
  距离到期不足 14 天会在启动日志里提醒。
- 开了它之后，`http` 请求会被 **307 到「同主机名 + https 端口」**，路径与查询照搬；端口是 443 时地址里不带端口。
- 自带 https 监听**默认启用 HTTP/2**（ALPN 协商，`allowHTTP1` 兼容老客户端；Express 4 不能直接挂 http2
  对象，所以 HTTP/2 流经本机回环转给内部 HTTP/1.1 处理，`req.ip` / 限流 / 审计仍按真实客户端地址）。
  个别环境不兼容时可在 `.env` 里设 `WEB_HTTP2=false` 退回纯 HTTP/1.1。
- 静态产物与 API 响应都会按 `Accept-Encoding` 压缩（静态产物优先 Brotli，带 ETag/304）；
  首次启动后会在后台把 `dist` 里的产物预压好，不占用请求线程。
- 反代仍然是正式对外更省心的做法（证书自动续期、HSTS、真实 IP）。两种可以一起用：本机监听兜底 + 反代对外。

### http / https 自动互跳

「https 到底能不能用」有两个来源，**本机在听就是铁的**：

1. 上面那个 **本机 https 监听** —— 确定的事实，不用探测，跳转目标是同主机名 + https 端口；
2. 否则靠**探测**：服务端定期请求 `WEB_PUBLIC_URL` 的 https 形态 + `/health`（只回进程状态的轻量端点）
   —— 给「https 挂在反代/隧道后面」的部署用。

拿到结论后自动引导：

| 结论 | 走 http 进来的请求 | 走 https 进来的请求 |
| --- | --- | --- |
| https 可用 | **307 → https** | 原样放行 |
| https 不可用（连续 3 次探测失败） | 原样放行 | **307 → http** |

几条边界，都是为了保证「不把用户带到打不开的地址上」：

- **两个来源都没有（没开本机 https、也没配 `WEB_PUBLIC_URL`）就完全不生效** —— 默认静默，现有部署行为不变；
  `WEB_HTTPS_REDIRECT=off` 可以只关引导（保留探测日志）。
- **走探测那条路时只对正式域名生效**：访问局域网 IP、`127.0.0.1`、其他端口的请求原样放行（那些地址没有证书，
  跳过去只会报错）；本机 https 监听则对**所有来访主机名**都跳（跳到同主机名的 https 端口）。
- **探测从没成功过就绝不降级**：有的机器访问不了自己的公网地址（NAT 回环 / DNS），那是探测的假阴性，
  不能据此把真实 https 用户踢回 http；只有「先探通过、后来连续失败」才判定不可用。
- 本机 https 监听在听（且没挂掉）时，结论直接是「可用」，不看探测。
- **反代没配 `WEB_TRUST_PROXY` 也不会死循环**：判定「这个请求是不是 https」时除了 `req.protocol`
  也认 `X-Forwarded-Proto`，反代已终止 TLS 的请求不会再被跳一次。
- 跳转用 **307**（保留请求方法与请求体），不用 301 —— 可用性会变，301 会被浏览器长期记住。
- 「https 可用吗」的现状会带在 `/api/health` 的 `config.httpsProbe` 里（含 `local` 那一项），
  页面的系统状态卡片/接口都能看到。

探测那条路的配置示例（`.env`）：

```ini
WEB_PUBLIC_URL=https://your.domain    # 站点正式地址；留空则退回 WEB_PUBLIC_ORIGIN 里第一个 https 地址
WEB_HTTPS_PROBE_INTERVAL_S=60         # 探测间隔；超时按失败计，默认 4s
```

探测方式的跳转目标 = 对外地址的**同源地址**换协议（路径与查询照搬），所以想让 http 跳到 `https://域名/...`
就把 `WEB_PUBLIC_URL` 写成 `https://域名`（别带 http 那边的端口）。

### 自定义重引导落点

默认的跳转目标是「同一个主机名」（本机 https 监听）或「对外地址的同源地址」（探测）—— 也就是
访问者用什么域名来就回什么域名。想统一收到正式域名（别人用 IP / 内网名 / 老域名访问也都引过去）就显式配落点：

```ini
WEB_REDIRECT_HTTPS=https://your.domain    # 要被引到 https 的请求落在哪
WEB_REDIRECT_HTTP=http://your.domain      # https 不可用时，要被引回 http 的请求落在哪
```

- 两个方向**各自独立**，只配一个也行；只配了落点的方向才「不看主机名」，另一方向按默认推导。
- 路径与查询照搬（`http://192.168.1.5/a?b=1` → `https://your.domain/a?b=1`）。
- 落点的端口要跟实际在听的端口对得上，对不上启动时会告警（比如落点写 443 但本机 https 监听在 8443）。
- 配置现状带在 `/api/health` 的 `config.httpsProbe.redirect` 里。

## 功能与权限

| 功能 | 游客 | 注册用户 | 管理员(低) | 超级管理员(高) |
| --- | :---: | :---: | :---: | :---: |
| 浏览游戏信息与社区 | ✅ | ✅ | ✅ | ✅ |
| 查询台、登记交友、发布车站 | ❌ | ✅ | ✅ | ✅ |
| 发帖 / 评论 / 点赞 / 删改自己的内容 | ❌ | ✅ | ✅ | ✅ |
| 自制谱：浏览 / 试玩 / 下载已发布的 | ✅ | ✅ | ✅ | ✅ |
| 自制谱：制作 / 存草稿 / 发布 / 改自己的 | ❌ | ✅ | ✅ | ✅ |
| 自制谱：删除任意作品、看未发布的 | ❌ | ❌ | ✅ | ✅ |
| 删任意帖与评论、封禁用户、发网页公告、看审计 | ❌ | ❌ | ✅ | ✅ |
| 查看网页数据（页面访问与接口请求统计） | ❌ | ❌ | ❌ | ✅ |
| 任命/撤销管理员、修改任意账号的角色与密码 | ❌ | ❌ | ❌ | ✅ |

- 管理员的每一次操作都会写入审计日志（`/admin/audit` 可查）。
- 超级管理员可在「管理后台 → 网页数据」查看各页面与功能的使用情况：按天折线图（页面访问 / 接口请求 / 合计，可点分项表单独看某一项）、区间汇总数字与分项占比。
  数据只保留按小时聚合后的次数，采集与落库都在后台完成，数据库暂时不可用时也不影响正常访问。
  页面访问由前端路由切换上报（游客也计）；接口请求不计健康检查、机器人专用接口、头像静态文件和统计接口自身，口径写在页面底部。
- 两级管理员不能改自己的角色，也不能把最后一个高级管理员降级或封禁 —— 否则就没人能再任命管理员了。
- 社区数据的身份是 `web:<账号ID>`，QQ 机器人的身份是纯数字 QQ 号，两者同库共存、互不覆盖。

## 游戏账号包（卡库）

用户的游戏存档导入后可做：查档名片的卡库展示、bot 的 b25/组卡、网站组卡器。

> **Our Notes 1.3.1 存档路径变化**：存档从 `Android/data/...` 迁到了应用私有目录
> `/data/user/0/<package>/files/<hex hash>/`，旧的外部存储取包工具因此失效；现在读取本机存档需要 Root，
> 没有 Root 的设备按 bdon.moe 的 Android 虚拟机教程用 StarMoe Box 读取/上传
> （<https://bdon.moe/account/box/guide>）。存档的加解密格式没变，浏览器里的本地解包照旧可用；
> 新版日服存档只有 `_profileId`、没有 `_accountid`，归一化时账号身份按 `_accountid ?? _profileId` 取。

**五种导入方式**：

| 方式 | 说明 |
| --- | --- |
| 存档文件 | 浏览器里本地解包，原件不出设备，含完整成绩。支持 StarMoe Box 导出的备份 JSON（`starmoe-{intl\|jp}-{profileId}.json`，`_starmoeBox` v1 + `_player`）、Root 拷出的存档文件 / 存档目录 zip（仍按原密钥解密）、gzip 压缩的 `_player` JSON（`.json.gz`）、旧 `ONPKG1:` 文本与原样 JSON |
| StarMoe 云存档 | 可选：用户按指引用 StarMoe Box 上传到 StarMoe 账号并授权给本站后，服务端凭开放平台应用密钥读回 gzip 存档（`/api/open/v1/saves/{intl\|jp}/{accountID}`，需在 `server/.env` 配 `WEB_STARMOE_OPEN_CLIENT_ID` / `WEB_STARMOE_OPEN_CLIENT_SECRET`，未配则不显示入口）；解压后的 `_player` 回浏览器做本地换算 |
| 截图识别 | 上传游戏截图（成员卡列表 / 留影卡列表两屏），服务端识别卡面与等级，**结果先进编辑器校对再保存**；截图会上传、识别完即用即弃 |
| 手动添加 | 直接打开编辑器从主数据里选卡填写 |
| haneoka API | 用户输入自己的 haneoka API 令牌（`hnk_…`，需 `team:read` + `games:read`），**浏览器直连** haneoka 开放平台读取 `GET /api/v1/open/me`、`/api/v1/open/game-accounts`（绑定的游戏账号：玩家 UID / 昵称 / 区服 / Rank / Rating）与 `/api/v1/team-data/{jp\|intl}`（Box 的成员卡、留影卡、角色评级、乐队道具、T.G.W），换算后进编辑器校对；令牌只存本机 localStorage（按记录 id），不经过本站服务器。导入记录（`package_id = 'haneoka-api'`）的 `game_uid` 就是 haneoka 绑定的玩家 UID，所以这类记录同样可以填玩家 ID / 绑定 bot / 导出；「导入记录」里的「更新」按钮留空用本机已储存的令牌，输入新令牌则在校验通过并把数据更新成功后覆盖已储存的令牌。haneoka 的 `awake`/`rank` 是 1 起数，换算成本站 0 起数；team-data 不含歌曲成绩与一般道具库存 |

- **编辑**：已有记录可在「导入记录」里编辑——成员卡/留影卡/角色评级/乐队道具等级/T.G.W/昵称/玩家 ID，
  以及三个公开开关。保存走 `PATCH /api/game-accounts/:id`（带 `cards`/`items` 时才加载主数据做**严格校验**；
  组卡器的 TGW 自动保存那条热路径不碰主数据）。校验口径：每类同一张卡最多一条、等级不超过卡自身
  （按特训/限界突破的）上限、区间检查；报错逐行给出原因。
- **玩家 ID 只对带可核对游戏账号的记录开放**（`game_uid` 非空：存档包 / haneoka API 来源）：它是 bot 查档/绑定的
  对号依据（按 ID + 服反查记录，取最近更新的那条），而手动添加 / 截图识别 / 旧版 haneoka JSON 都没有可核对的
  游戏账号，放任填 ID 就等于认领别人的查档记录。这类记录里该字段只读，服务端同样拒（**清空除外** ——
  撤掉历史误填不伤别人）；「bot 绑定码」同理只签给有游戏账号身份的记录。
- **haneoka API 导入覆盖已有存档包记录时**（同 `game_uid + server`）：haneoka 不提供成绩与一般道具库存，
  若旧记录里已有歌曲成绩 / 一般道具，则保留旧成绩、旧一般道具库存与旧「歌曲完成状态」公开开关，只更新
  haneoka 能提供的卡库 / 养成 / 昵称 / 玩家 ID / T.G.W；「更新」时只 PATCH 乐队道具，同样不碰一般道具与成绩。
- **改服务器 / 删除**：记录列表里可以改「服务器」（用来纠正导入时选错的服：明细是 master id + 数值，本身
  与服务器无关，改完卡名卡面就能正常解析），以及删除记录（软删）。改服务器若撞上**同账号同服的另一条记录**
  —— 包括界面上看不见的已删除记录（软删不释放唯一键）——会**自动合并**：以正在改的这条为准，另一条清掉，
  本条还空着的备注 / 玩家 ID / TGW / 可见性从它继承。见 `database/src/db/repos/accounts.ts` 的 `updateVisibility`。
- **导出 haneoka JSON**：`GET /api/game-accounts/:id/export/haneoka`（仅所有者）。格式细节与
  「tw/en/kr → intl、jp → jp」的区服映射、`releaseId` 的实时探测（抓不到就省略）见
  `server/src/services/haneokaExport.ts` 与 `server/src/upstream/haneokaRelease.ts`。
- **导出 StarMoe Box JSON**：`GET /api/game-accounts/:id/export/starmoe-box`（仅所有者，需要有游戏账号 UID）。
  生成 `starmoe-{intl|jp}-{profileId}.json`（`_starmoeBox` v1 + `_player`），可在 StarMoe Box 里「选择文件」
  重新导入。实现见 `server/src/services/starmoeBoxExport.ts`：用主数据等级阈值把本站存的**等级**反推成
  存档的 `_exp`，特训/觉醒/限界突破从 0 起数还原成 1 起数；不保存的回忆（`_memory`）与逐条 `_topHighScoreRatings`
  会省略 / 合并成总 rating 一条。
- 新三种来源没有成绩数据：建档时歌曲开关默认关，bot 侧的 b25/歌曲状态会提示「未导入成绩」。

### 截图识别（改代码前先读）

- 识别在**服务端**（`server/src/services/recognition/`）：客户端只用 canvas 把图压到最长边 2048 并转 PNG 后
  逐张裸流上传（`POST /api/game-accounts/recognize?server=&kind=`），单张一次、带进度。
- 对齐是识别的全部：**游戏列表里显示的卡面是「member_thumbnail 的一个统一窗口」**（实测标定：
  缩略图 x 15%~100%、y 7%~30%），留影卡是整张 `snap_thumbnail`；对卡用**窗口对齐后的灰度 NCC**
  （20×22 / 32×19），不是哈希——试过 8×10+z 分数与 dHash，全都分不出卡（真卡与错卡都在 0.85+）。
  运行时会先在格子里搜「内容框」（相位随滚动而变），网格候选按「等级文字行偏移要整屏一致」排序。
- 参照图按 (server, master 版本) 落盘缓存（`data/mastercache/recognition/`），首次构建拉全服卡图（~15MB），
  之后离线可用；格式里 `RECOGNITION_FORMAT` 变了会重建。
- **等级 OCR 是尽力而为**：数字模板包（`digit-templates.ts`，生成物）从实机样张离线抽取 + 人工/真值标注聚类而成；
  读不出就给 null、绝不猜数，编辑器里标黄让用户补（有批量设值）。游戏 UI 字体改版要按
  `scripts/build-digit-templates.ts` 头部记录的流水线重跑。
- 验收脚本：`scripts/verify-recognition.ts`（拿实机样张跑全流程，可带账号包真值逐卡对照）、
  `scripts/verify-account-edit.ts`（编辑校验）、`scripts/verify-haneoka-roundtrip.ts`（导出导入往返）。

## 社区搜索

「社区 → 搜索」一次搜遍四类内容，分组返回：

| 搜什么 | 匹配 |
| --- | --- |
| 帖子 | 标题 + 正文 |
| 用户 | 昵称 + 用户名 |
| 交友名片 | 昵称 + 游戏 ID |
| 车站 | 房号 + 留言 + 提交者昵称 |

输入带 300ms 防抖，并会取消上一次未完成的请求（否则快速改词时先发的慢请求会把新结果覆盖掉）。
搜索词会同步到地址栏（`/community/search?q=…`），可以直接把结果链接发给别人。

某一类搜索失败（比如 MongoDB 临时不可用）不会让整个搜索失败，那一组会标记出来并提示「结果可能不完整」。

> 帖子搜索用的是 `LIKE '%词%'`，前导通配符用不上索引。论坛这个体量没问题；
> 真涨到几十万帖，该换成 FULLTEXT 索引。用户输入里的 `%` `_` 和正则元字符都会转义 ——
> 否则一个 `%` 就等于全表返回，一个 `(a+)+` 能让 MongoDB 陷入灾难性回溯。

## 自制谱

「社区 → 自制谱」是玩家自己做谱的地方：可视化编辑器写谱 → 存草稿 → 发布 → 列表里试玩/下载。
发布时会**自动在论坛「自制谱」板块生成一篇讨论帖**（重复发布不会重复发帖，帖子被删才重建）。

- **编辑器**（`/community/selfmade/:id/edit`）：24 轨纵向卷帘，时间自上而下（与游戏观感一致）。
  支持全部 17 种操作码（普通/滑条/辅助点/Combo）、拖动与改宽、框选、复制粘贴、撤销重做（Ctrl+Z/Shift+Z）、
  吸附到 1/1~1/32 小节、属性面板逐字段编辑、谱面级 JSON（BPM/拍号/fever…）与一键重算时间。
  下面挂着轻量试听（音频 + 播放头同步，可调速、可设偏移对齐），以及一个按钮门控的
  **游戏播放器预览**（点开才拉那约 40MB 的共享素材，素材**直连上游 CDN**，不过本站服务器）。
- **滑条**：选中两个以上音符即可「连成滑条」，首尾自动变成 SlideBegin/SlideEnd，中间按 1/2~1/16 小节
  插值出 Combo 路径点（id 按官方规则 `序号×10000+lineId` 分配）；想让某个点变成 Hidden 辅助点，
  选中它在属性面板里改 op 即可。
- **音源**：默认跟官方歌曲走；也可以上传 mp3（`WEB_CHART_AUDIO_UPLOAD=true` 时开放），
  服务端按文件头判定类型、从 MPEG 帧头解析采样率、内容寻址存一份，支持 Range 拖动播放。
  对不齐时用编辑器的「偏移」微调。
- **保存**：3 秒防抖自动保存 + Ctrl+S 手动保存，带 `expectedUpdatedAt` 乐观锁 ——
  两个标签页同时改，后保存的会拿到 409 而不是覆盖别人的改动。
- **权限**：草稿只有作者与管理员看得到；编辑仅限作者；删除作者或管理员（管理员删除写审计）；发布/下架仅作者。

### 实现要点（改代码前先看这几条）

- 谱面一律是游戏原格式 `nnnotes.live-score/1`，**存什么就播什么、导出什么**，中间零转换。
- 播放器要的 `chart-site` 清单是**服务端合成**的：替换谱面本体的那一条资源，
  其余（场景/音符素材/着色器，约 40MB）继续指向官方内容寻址缓存；上传音源时还要改写
  `live-audio.json` 里曲目那一层。清单里每条资源的 `size` 必须与实际发出的字节数**逐字节相等**
  （播放器会校验），所以谱面本体是 `res.end(chart_data)` 原样发出，**绝不能重新序列化**。
- **静态素材不在本站中转**：上游基址写在客户端（`client/src/config/asset.ts`，可被
  `VITE_ASSET_BASE` 覆盖）—— 官方谱的清单地址由前端拼、音符皮肤与打击音效只从服务端拿
  "素材名"、官方音源在详情接口里附 `audio.asset`，浏览器全部直连素材站（上游带 CORS 与
  长缓存，实测 `access-control-allow-origin: *`）。所以合成清单里的共享素材必须是
  **上游绝对地址**，不能写成相对路径 —— 清单挂在 `/api/charts/custom/<id>/` 下，
  相对路径会被播放器解析回本站。`/api/charts/site/...` 与 `/api/charts/audio/upstream/...`
  两条代理路由保留，只作旧客户端与上游抖动时的兜底，新代码不要再用。
  换素材站 = 改 `VITE_ASSET_BASE`（重新 build 前端）+ `WEB_ASSET_BASE`（重启后端），**两边必须一致**。
- 保存时服务端会重算纯派生字段（tick / 轨道镜像 / counts / 小节线…）并校验形状；
  时间模型见 `server/src/services/chartService.ts` 顶部注释（按拍号段 + BPM 段分段线性，
  用 8 份官方谱 6221 个音符验证过）。
- 上传音频的孤儿文件由每日清理任务处理：只删**没有任何未删除谱面引用**且落盘超过 7 天的文件。
- **音效的 FLAC 会转成 WAV 再发**（`server/src/services/chartAudioWav.ts`）：游戏音效素材全是
  FLAC，而 iOS 的 WebAudio 没有 FLAC 解码器（安卓上一些老内核也一样），播放器一预载音效就
  "载入失败（音频解码问题）"。上游改不了，所以清单里那 17 条 flac 改成 `/api/charts/wav/<sha>.wav`
  —— 服务端用 `@wasm-audio-decoders/flac`（MIT，唯一新增的运行时依赖）**首次请求时**转码并落盘
  到 `data/chartcache/wav/`，之后按内容寻址长期缓存（一首歌约 8MB，多张谱共用）。
  官方谱面的预览也因此**不再直连上游清单**，而走 `/api/charts/manifest/<musicId>/<难度>.json`
  （上游清单是相对路径，挂到本站会被解析回本站；顺便做 flac→wav）。除清单本身，几十 MB 的
  共享素材仍然浏览器直连素材站。
  **部署时要 `npm install`**（新增依赖；解码器是 ESM-only 包，`tsx`/`tsc` 都按 CJS 跑，
  加载方式见该文件里的 `importEsm`）。
- **解不开音频时要查得出是哪一条**（`client/src/components/chart/ChartStage.vue`）：播放器解不开音频时
  抛出来的只有一句 `EncodingError: Unable to decode audio data` —— 不带文件名、不带字节数，
  手机上报上来无从查起（是音效还是曲目？文件没下来，还是这台设备压根不支持这种编码？）。
  播放器活着的时候**临时**包一层 `decodeAudioData` 记下失败现场（字节数 / 文件头 / AudioContext 状态），
  再对着清单把字节数翻成逻辑键，写进错误行与「复制错误信息」里；同一份清单还会**自动重来一次**
  （手机上这类失败常常是一次性的：内存吃紧、切后台）。只记不改，播放器销毁即还原。
  注意：**站上发的内容本身是好的**（清单与 `/api/charts/wav/*.wav` 逐字节校验过，
  桌面 Chrome/Edge 全部解得出）—— 真出现解码失败时，先看报出来的那条资源再动服务端。

## Sonolus 服务器

站点内置一个 [Sonolus](https://sonolus.com) 谱面服务器（挂载在 `/sonolus`，与网页同进程）：

- **官方谱面**与**自制谱**是两个**独立入口**（首页两个 `level` 按钮，各带
  `infoType: official|custom`）：客户端点进去时会请求
  `GET /sonolus/levels/info?type=<infoType>`（规范里这个查询参数就叫 `type`），
  我们据此只回对应的那一个分区；不带参数时两个都给（兼容）。
  关卡命名分别是 `official-<musicId>-<难度>` 与 `custom-<id>`；
- **排序统一按 ID 逆序**（官方 musicId 递减、自制 `c.id DESC`），同歌的难度按 easy→expert；
- **搜索**：纯数字按 ID 前缀匹配；文字匹配**五种语言的曲名 + 假名读音 + 乐队名**
  （`MasterText` 一行就带日/英/繁/简/韩，不用拉别的地区 master），归一化会做小写、
  全角转半角、**片假名转平假名**（敲「ハルヒカゲ」也能搜到「はるひかげ」）；
- **列表只筛条目、只给当前页拼 item**（以前每次现建几百个 item，0.54s → 0.22s）；
- **封面发 PNG**：master 给的地址是 webp，客户端解码不出来会显示默认图案 ——
  改从谱面站 bundle 按曲绘名取 PNG，并给 URL 带 `?v=` 版本号（换过格式，旧缓存要作废）；
- **引擎是 `haneoka-gakuen/sonolus-our-notes`**（原生 Our Notes 引擎，TypeScript/sonolus.js）；
- 谱面数据在**客户端点到时才转换**：`nnnotes.live-score/1` → 引擎的 LevelData。
  转换器在 `server/src/sonolus/chartToLevelData.ts`，**移植自该引擎配套的
  `haneoka-gakuen/cassiopeia-plugin-sonolus`**（MPL-2.0）—— 那是这套 archetype 词表的权威映射。
  我们谱面的 `op` 就是原生 `NoteOperateType`，所以不需要中间的 SS/USC 格式；
- 引擎资源双轨：`data/sonolus/engine/` 有本地包就用本地的，否则退回 npm 包 `sonolus-next-rush-engine`
  （**旧引擎，词表对不上、谱面跑不起来**，只是兜底用）；
- 默认皮肤/背景/特效/粒子随代码放在 `server/assets/sonolus-defaults/`（MIT，来自上游仓库）。

> 客户端「添加服务器」要填**站点根地址**（如 `http://<host>:3002`，带上 `http://`）——
> `/sonolus` 前缀是客户端自己拼的，填成 `…/sonolus` 会变成 `/sonolus/sonolus/info` 而 404。

### 自制谱的准入（只上架引擎跑得动的谱）

新引擎把上一代表达不了的写法都表达了（滑条头划键 op41、引导线里的判定点 op101/102、
计连击的路径点 op120），所以**没有"引擎表达不了"的 op 了**，剩下的规则在
`server/src/sonolus/compat.ts`（单一事实源）：

- 编辑器「校验」页签里的 **Sonolus 兼容性** 一节会列出这张谱的问题（可点击跳到对应音符）；
- 作者也可以通过 `GET /api/charts/custom/:id/sonolus-check` 拿到同样的报告；
- **连击口径一致性**：引擎按 archetype 决定计不计连击、**不看谱面的 `judgement`**，
  两者不符时报出来（这类谱面在 Sonolus 里的连击数会与游戏不一致）；
- 判定标准是**官方谱面回归**：逐张转换官方谱，转换后的判定音符数必须等于官方满连数。
  两个脚本各跑一遍（改动转换器后**务必先跑**）：
  `npm run sonolus:report`（只跑本地缓存过的谱，快）与
  `npm run sonolus:coverage`（按 musicId 现拉一批，慢但覆盖面广，最后一行会打印走到过哪些 op）。

### 本地引擎包

引擎产物不在仓库里（`data/` 不入库），要自己构建一次：

```bash
cd server
npm run sonolus:build-engine                   # 克隆+构建 → data/sonolus/engine/
npm run sonolus:build-engine -- --skip-pull    # 不更新仓库，直接重建
npm run sonolus:build-engine -- --repo D:/src/sonolus-our-notes   # 用已有的仓库副本
```

脚本（`server/scripts/build-engine.ts`）要点：

1. **需要 Node >= 24**（仓库的构建脚本是裸 TypeScript，靠 Node 的类型剥离跑）。本机没有就把
   免安装的 Node 解压到 `server/data/sonolus/build/tools/node/`（`node.exe` 在这一层），脚本会自动发现；
2. 包管理器用 corepack 按仓库的 `packageManager` 拉 **pnpm 11.14.0**（会 `corepack enable` 并把它挂到 PATH 前头 ——
   仓库的 build 脚本内部还会再调一次 `pnpm`）；
3. `pnpm install --frozen-lockfile` 会应用仓库自带的编译器补丁，**装完立刻校验补丁的 sha256**
   （`scripts/verify-compiler.ts`）；不过就清掉 `node_modules` 重装一次。
   Windows 上最容易踩的是 `core.autocrlf`：补丁文件被换成 CRLF 就整份构建失败，脚本会关掉自动转换并按 LF 重新检出；
4. `pnpm build` 依次编译 play/watch/preview/tutorial 四个 facet（默认 `SONOLUS_BUILD_JOBS=1` 省内存，首次要几分钟），
   产物在 `dist/`；
5. 把 `dist/` 里五个 `Engine*` 文件 + 许可证/出处文件（`LICENSE*`/`NOTICE.txt`/`SOURCE.txt`，MPL 要求一起发）
   复制进 `data/sonolus/engine/`，并生成 `engine.json`。

**Windows 上还要给仓库的 `scripts/build.ts` 打两处执行补丁**（脚本自动做，`git pull` 前会自动还原）：
`node_modules/.bin/sonolus-cli` 要指向 `.CMD`，以及那次 `spawn` 要带 `shell` ——
Node 从 2024 年起拒绝无 shell 地 spawn `.cmd`（报 `EINVAL`）。

装好后**不用重启**：服务器下次请求会自己发现本地包并改用（日志里会打 `引擎 item 就绪：<名字>（local）`）。
`engine.json` 是元数据、已存在就不覆盖，想改名字/标题直接编辑它或加 `--name/--title`。

```
data/sonolus/engine/
├── engine.json          # { name, title, subtitle, author, skin, background, effect, particle }
├── EngineConfiguration / EnginePlayData / EngineWatchData / EnginePreviewData / EngineTutorialData
├── LICENSE* / NOTICE.txt / SOURCE.txt     # 引擎的许可证与出处（MPL-2.0 要求随产物一起发）
└── EngineThumbnail      # 仓库不带缩略图，沿用已有的那张
```

换引擎不止是换文件：**LevelData 的词表跟着引擎走**。装别的引擎（或换回旧的 dayla-rush）时，
`chartToLevelData.ts` 得一起换成对应词表 —— `server/scripts/use-engine.ts` 的注释里也写了这一点。

### 官方素材（皮肤 / 打击音 / 粒子 / 背景）

**默认走镜像**：`server/src/sonolus/mirrorAssets.ts` 把 **haneoka.org**（这套引擎的官方宿主）的
**整份引擎 item**（含皮肤/音效/粒子/背景）搬过来（开关 `WEB_SONOLUS_MIRROR`，默认开；上游站点/引擎名可用
`WEB_SONOLUS_MIRROR_BASE` / `WEB_SONOLUS_MIRROR_ENGINE` 换）。两边的 SRL 都是**内容寻址（sha1）**，
所以镜像只是把字节搬进自己的存储：哈希一致 ⇒ 我们的 `/sonolus/srl/<hash>.<ext>` 与上游
`/sonolus/repository/<hash>` 是同一份内容（客户端甚至能命中同一份缓存）。
上游 item 的 `##LOCALIZE:{…}` 记号出线前会转成纯字符串；上游取不到就回退到下面那套自研素材。

**为什么连引擎产物一起镜像**：粒子名两边的契约不同 —— 我们自己构建的是 `main` 分支（声明 1507 个
`Our Notes <profile> <base> W<n> P<n>`），他们线上是 r163（粒子 item 里 4447 个名字，两种命名只有 7 个重合）。
**用我们的引擎配他们的粒子包 = 一个粒子都不响**。实测两边 archetype 词表完全一致（我们 40 个他们全有），
所以我们的 LevelData 在他们那版引擎上照跑；镜像后粒子命中 **4446/4447**。

**启动时预热**（`warmMirror`）：上游只在启动时被打一次，字节落到 `data/sonolus/assets/`（内容寻址）、
item JSON 落到 `data/sonolus/mirror/`，之后重启都命中缓存 —— 既是别把上游当 CDN 用，也是上游挂了还能跑。

> 为什么以镜像为准：自研那套按游戏图集的名字拼，音符本体能对上，但只有烘焙方知道
> **长条那 16 格渐变的朝向**（他们的 `Our Notes Native Line *` 是 100×8 的**横向**渐变条 ——
> 横向才是长条的长度方向；我们一开始做成了竖排，方向反了）这类细节。
> 实测他们的皮肤覆盖引擎声明的 327 个名字里除 `… Left 6`（游戏里没有第 6 档左侧端盖）和
> 两个箭头动画帧之外的全部。

**自研素材（镜像的兜底）**：`server/src/sonolus/officialAssets.ts` 把游戏素材按**新引擎期望的名字**填进去
（开关 `WEB_SONOLUS_OFFICIAL_ASSETS`，默认开）。精灵的对应关系不是猜的：

- 引擎的 `contract/native-note-geometry.json` 给了每个原生音符部件的**源图尺寸**，
  拿它跟游戏图集里 `notes_<族>_side_<变体>` 的实际宽度一对，比例在 11 个端盖上完全一致（7.183±0.002），
  于是「左/右侧 + 倾斜 0..6」↔「`_L`/`_R`、`_-1..-5`、`_0..6`」的对应关系唯一确定；
- 主干（`Main Left/Middle/Right`）是那张 10px 宽的源条按 0.4/0.2/0.4 切的三块
  （契约里八个族的主干宽度与边框都是同一个值）；
- 打击音照抄引擎自己的 `nativeSoundPackClips` + `nativeSoundCueSuffixes`（clip 名 → 游戏文件名）。

**两个细节坑**（都是真机上"看着不对"才发现的）：

- **长条带要发纯色，不要发渐变**：引擎把长条切成若干段、每段挑一格拉满 —— 只要格子之间有内容差，
  段与段之间就必然出现色阶（真机上的"一格一格"；切成平的、重采样成斜坡都试过，都躲不掉，
  因为格数固定 16 段数却最多 24，同一格会被重复使用、斜坡会原地重启）。
  现在 48 格内容完全相同（拼图时合并成一块），颜色取 `rgb(160,180,252) @0.96` ——
  与旧引擎皮肤把连接带涂成的颜色、以及 bot 谱面预览的 `NODE_BRIGHT_FILL.SlideConnect` 是同一个值。
- **中继点/轨迹点的"菱形"要发**，但**内容得是透明的**：引擎把它们画在 `mark` 区（约 **14:1** 的扁矩形，
  `mark.w=186.8/850`、`mark.h=13/850`），而游戏给的是 69×69 / 65×65 的**方图** —— 拉进去就是一条横贯长条的
  色带，一条滑条上几十个中继点连起来正是"一格一格"。但又不能不发：`VisibleSlideTickNote.render()`
  第一行 `if (useFallbackSprite) return`（开关就是它在不在），不发的话**中继点整块不画**。
  中继点本来就由原生素材（kind 7 = Node）画出来了，这个额外标记留空即可。
- **判定区高光要走九宫格**：源图 144×144 是个**环**（描边在离边 60px 处、中间透明），
  整张拉进 12.3×1.7 的长条里，描边会挤到中间去（看起来"判定线变小了"）。
- **精灵要带 padding**：游戏图集里每个精灵有 `textureRect`（紧致）和 `rect`（含 margin），
  引擎**按带 padding 的尺寸摆放**（`nativeNoteGeometry.ts` 的注释："Our packer restores m_Rect
  padding, so place that padded image around the tight cap centre"）。只发紧致版，端盖会被拉宽约 6%
  并内移 1px，真机上是**音符左右各多一条硬边线**。做法：紧致裁剪放进一张 padding 大小的透明画布。
- **车道底图要"拉直"**：`lane_base` 是**预烘焙了透视**的屏幕空间素材（上窄下宽的梯形），
  play 里引擎把它放进收敛四边形正好对上，但**预览是正交视图**（引擎注释："Keep the chart
  coordinates orthographic"），同一张图塞进平直面板会留空 → 表现为"预览里轨道背景没占满"。
  逐行把不透明范围拉开铺满，得到矩形版，两种视图都占满。

没做的部分（引擎里有名字、我们不发，走引擎自己的回退链）：多押提示线
（`Our Notes Simultaneous Line`，回退到标准 `#SIMULTANEOUS_*`）、划键箭头的动画帧
（`Native Flick Arrow Animation Skin 00x`，不发就是静态箭头）、
原生粒子（`Our Notes <profile> <base> W<n> P<n>`，需要从游戏运行时烘焙）。

**自检**：`npm run sonolus:check-assets` 拿引擎**四个 facet** 里声明的名字
（`skin.sprites`/`effect.clips`/`particle.effects`）跟我们生成的素材对一遍，只报
「引擎要的我们有没有」；上面那些回退项被列为预期内，其余**缺一个就退出码非 0**。
加新映射后跑它 —— 它抓到过两个真错：标准音效 clip 写成 `'Perfect'` 而不是 `'#PERFECT'`
（引擎认不出来，那个音效永远不响）、以及下面这类"缺了整块不画"的精灵。

**哪些精灵是"缺了整块不画"**（不是少一层皮），加/改素材时优先保它们：

| 精灵 | 缺了会怎样 |
|---|---|
| `Our Notes Outside Line` | 轨道白框不画（play/watch/preview/tutorial 四处都靠它） |
| `Our Notes Slide/Active Slide Connection *` | 长条带整条不画（`SlideConnector` 先拿它们的 exists 当闸门） |
| `Our Notes Native Line {Normal,Pressed,Missed} 0..15` | 长条本体的带子不画（源图纵向 16 等分，游戏那张自带渐变） |
| `Our Notes Diamond Green/Yellow` | 滑条中继点整块不画（`VisibleSlideTickNote` 一进门就 return） |
| `Our Notes Note Green {Left,Middle,Right}` | 长条的"原生端盖 + 主干"覆盖层不启用 |
| `Our Notes Stage / Judgment Line / Lane Tap Area / Guideline*` | 车道底图、判定线、判定区高光、分隔线不画 |

## 敏感词

社区内容的写入点（发帖、评论、昵称、交友名片、车站留言、网页公告）都会过一遍词库。
**高级管理员可以在「管理后台 → 敏感词库」里直接增删**，支持逐条编辑与批量粘贴。

词库是一个纯文本文件，默认在 `server/data/sensitive-words.txt`，**一行一个词，`#` 开头是注释**：

```
# 我的词库
广告
代充
```

- 文件在服务首次启动时自动生成（带格式说明）。**改完保存立即生效，不用重启。**
- **界面和文件是同一份数据**：管理页保存时会改写这个文件（保留开头的注释说明），
  所以你手改文件、或用界面改，效果完全一样，不存在两套数据谁为准的问题。
- 匹配前会做归一化：忽略大小写、全角转半角、并去掉词中间的空格与常见符号 ——
  写了「广告」之后，「广 告」「广-告」这类写法同样会被拦下，**不用**把变体都列一遍。
- 也可以在 `.env` 的 `WEB_SENSITIVE_WORDS` 里用逗号分隔追加几个词。
  这些词在管理页里是**只读**显示并单独分组 —— 它们来自配置文件，改不了。
- 命中时会告诉用户是哪个词触发的（最多列三个），方便对方修改后重发。
- 每次修改都会写进审计日志（`/admin/audit` 可查，记录词条数的前后变化）。

> 词库默认是空的 —— 拦什么由你决定。系统只提供机制，不预置任何词条。

## 头像

用户可以在 Profile 页上传头像。图片**在浏览器里先缩到 256×256 并居中裁剪**再上传，
所以手机拍的几 MB 原图也不会拖慢传输。服务端不信任客户端声明的类型，
会按文件头重新判定，只接受 PNG / JPEG / WebP / GIF，上限 512KB。

文件名是内容哈希，因此同一张图重复上传只占一份，且可以长期缓存。头像存在
`server/data/avatars/`；也可以继续用「粘贴图片链接」的方式使用外链头像。

**交友名片采用账号头像**：登记/更新名片时把当前头像写进名片（站内相对地址），换头像或
撤下头像时自动同步过去，不用重新登记。QQ 机器人的交友列表图认这个地址 ——
它按 `WEB_PLATFORM_BASE` 把相对地址拼成绝对地址去拉，并对网页用户标注「网页用户」。

## 论坛的图片与视频

发帖与评论都能上传本地的图片或视频（编辑框上方的「图片 / 视频」按钮），传完**插到光标处**：

- **图片**：浏览器里保持比例压到最长边 1920 再以 WebP 上传（GIF 原样保留动图 —— canvas 会把它压成第一帧）；
  服务端按文件头判定类型，只收 PNG / JPEG / WebP / GIF，上限 8MB。
- **视频**：**裸流直传、不转码**，只收 mp4 / webm，单文件默认上限 100MB；上传带进度条，
  上限与开关见 `WEB_FORUM_VIDEO_MAX_MB` / `WEB_FORUM_VIDEO_UPLOAD`。
- 存储与头像同一套：**内容寻址**（文件名是 sha1），重复上传只占一份，`Cache-Control: immutable`
  长期缓存，落在 `server/data/forum-media/`（`WEB_FORUM_MEDIA_DIR`）；视频支持 Range，可拖进度条。
- 正文里**独占一行的媒体直链自动变成播放器**：本站上传的 `/api/forum/media/<sha1>.mp4|webm`，
  或外站的 `.mp4` / `.webm` 直链；写 `<video src="…" controls></video>` 标签也行。
- 读取不需要登录（帖子对游客开放，媒体跟着内容走）；文件名是内容哈希、不可枚举。
- 没人引用的上传（传了没发、编辑时删掉的）每天清一次：删**没有任何帖子/评论引用**且落盘超过 7 天的。

## 安全措施

- 密码用 `node:crypto` 的 scrypt 加盐哈希；登录失败时对不存在的用户也走一次等量计算，避免靠响应时间枚举用户名。
- 令牌是 httpOnly + SameSite=Lax 的 Cookie，前端拿不到；改密码/封禁会让 `token_version` 自增，所有旧登录立即失效。
- 写操作额外校验 Origin/Referer（配合 SameSite 形成纵深）。
- 注册/登录/发帖/查询有按 IP 的滑动窗口限流；`WEB_REGISTER_ENABLED=false` 可一键关闭注册，`WEB_REGISTER_INVITE_CODE` 可切换为邀请码制。
- 论坛正文按 Markdown 存储，渲染前强制过 DOMPurify；上游公告的正文 HTML 同样净化后才显示。
- 代理到 bot 的路径来自代码里的白名单，不接受任何用户传入的路径；查询参数同样只认该端点声明过的那些。
- 上传的图片与视频按文件头判定真实类型（视频只认 mp4/webm 容器），并且文件名与路径做过白名单校验（挡路径穿越）。

## 已知限制

- **榜线数据依赖数据库 API（bot 的榜线表）**。bot 在数据库 API 不可用时会降级到自己的 SQLite 采样，那段时间网页读到的是最后一次同步进库的数据。页面会在数据超过 3 小时未更新时显示「数据可能滞后」的提示，不会假装它是最新的。
- 交友与车站写入的是 bot 正在使用的集合，所以网页用户也会出现在机器人的交友列表图里（标为「网页用户」，头像用其账号头像）。车站留言暂不带头像，机器人那边是占位块。车站的房号有效期必须与 bot 的 `STATION_TTL_S` 保持一致（默认 150 秒）。
- 聊天室的出图结果按内容哈希存在 `server/data/attachments/`，默认保留 14 天。

## 后续可以加的东西

导航结构集中在 `client/src/router/nav.ts`，新增版块时改这一个文件 + 加一个 `views/` 目录 + 一个 `api/` 模块即可。聊天室的表结构已经支持多人房间（`web_chat_rooms.kind` 留了 `public`），开多人模式不用迁移数据。

## 许可

**MIT**，全文见 [LICENSE](LICENSE)。

谱面播放使用 [ournotes-player](https://github.com/empty-sekai/ournotes-player)（AGPL-3.0）的
**未修改**产物：它附带的浏览器嵌入例外允许在浏览器中原样加载并与本站前端链接，
前端代码不因此受 AGPL 约束。产物与上游的许可文件放在
`client/public/vendor/ournotes-player/`，由页面以独立模块原样加载（不经打包器改写）。

本仓库**不包含任何游戏资源**；谱面、贴图、音频、场景数据全部在运行时从上游公开数据源获取，
版权归 Bushiroad 及游戏权利方所有。
