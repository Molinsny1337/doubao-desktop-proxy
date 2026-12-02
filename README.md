# 豆包工作反向代理

为 OpenAI Chat Completions 客户端提供豆包工作接口。Linux 服务器通过官方 OAuth 账号池运行，无需图形桌面；Windows 同时支持账号池与已登录的豆包桌面客户端。需要 Node.js 22 或更新版本。

| 模式 | 启动命令 | 默认 Base URL | 账号与会话 |
| --- | --- | --- | --- |
| Windows 桌面 | `node app.mjs start` | `http://127.0.0.1:47831/v1` | 使用绑定的豆包工作版窗口，续聊同一个会话 |
| 账号池 | `node app.mjs pool` | `http://127.0.0.1:47833/v1` | 通过官方 OAuth 登录，每次请求在选定账号下创建工作会话 |

两个模式都使用 `node app.mjs key` 显示的代理密钥，首次运行时自动生成。在客户端中选择 **OpenAI 兼容 / Chat Completions**。用 `DOUBAO_PROXY_PORT` 可覆盖监听端口。

## Linux 服务器

长期部署可按 [systemd 部署说明](deploy/README.md) 安装服务，配置开机启动、账号登录和 SSH 端口转发。单用户前台运行也可以直接使用以下命令。

1. 在豆包开放平台登记下文所列权限和回调地址。
2. 在自己的电脑打开 SSH 会话，把 `user@server` 换成服务器地址。

```sh
ssh -o ExitOnForwardFailure=yes -L 47833:127.0.0.1:47833 -L 47834:127.0.0.1:47834 user@server
```

3. 在该远端会话中进入项目目录并运行下列命令（Bash）。用本机浏览器打开终端显示的官方授权链接。完成回调后，`node app.mjs` 会启动账号池。

```bash
read -rp 'App ID: ' DOUBAO_APP_ID
read -rsp 'App Secret: ' DOUBAO_APP_SECRET; echo
export DOUBAO_APP_ID DOUBAO_APP_SECRET DOUBAO_NO_BROWSER=1
node app.mjs account login work
node app.mjs key
node app.mjs
```

保持 SSH 连接，在自己电脑上的客户端填写 `http://127.0.0.1:47833/v1` 和上一步显示的密钥。账号池默认只监听回环地址。需要在内网监听其他接口时，可设置 `DOUBAO_PROXY_HOST` 为服务器的 IPv4 或 IPv6 地址；通过公网使用时，在代理前配置 HTTPS。

## 登录账号并加入账号池

1. 在豆包开放平台配置应用、发布并为目标用户开通使用权限。申请 `doubao:model:read`、`doubao:session:create` 和 `doubao:session.event:read`。需要在访问令牌过期后继续使用时，按平台要求开通 `offline_access`。
2. 在应用的 OAuth 回调地址白名单登记 `http://127.0.0.1:47834/oauth/callback`。自定义时，`DOUBAO_REDIRECT_URI` 的地址、端口和路径都需要与登记值一致。
3. 在项目目录打开 PowerShell 7，设置应用凭据，逐个登录。每次登录会打开豆包官方授权页，请在浏览器确认或切换到目标账号。

```powershell
$env:DOUBAO_APP_ID = Read-Host '豆包开放平台 App ID'
$env:DOUBAO_APP_SECRET = Read-Host 'App Secret' -MaskInput
node app.mjs account login work
node app.mjs account login personal
node app.mjs account list
node app.mjs account use work
node app.mjs pool
```

首个账号会成为默认账号，列表里的 `*` 标出当前默认项。已运行的账号池会在下一次请求时读取最新选择。指定单次请求的账号，可在模型查询和对话请求上都带 `X-Doubao-Account: personal`。中文别名在请求头中用 `encodeURIComponent` 编码。账号由调用方选择；上游限流或拒绝授权时，客户端会收到对应错误。

Windows 通过 DPAPI 加密凭据，默认保存在项目的 `.local` 目录。Linux 通过 AES-256-GCM 加密凭据，使用 `$XDG_STATE_HOME/doubao-desktop-proxy`，未设置 XDG 路径时使用 `~/.local/state/doubao-desktop-proxy`。Linux 目录权限为 `0700`，账号库、加密密钥和代理密钥为 `0600`。备份请同时保存 `accounts.json`、`accounts.key` 和 `client-key.txt`，并保护整个备份。设置绝对路径 `DOUBAO_STATE_DIR` 可为 CLI 和服务指定同一个专用状态目录。

再次运行同一别名的登录命令可为该账号续期。使用 `node app.mjs account remove personal` 移除本机保存的凭据。若需撤销已有授权，请同时在豆包账号的授权管理中操作。关闭离线访问时可设置 `DOUBAO_OFFLINE_ACCESS=0`，访问令牌到期后需再次登录。刷新令牌需要在服务启动环境中保留对应应用的 App ID 和 App Secret。

在另一个 PowerShell 7 终端查看指定账号的真实模型 ID：

```powershell
$key = (node app.mjs key).Trim()
$headers = @{ Authorization = "Bearer $key"; 'X-Doubao-Account' = 'work' }
$models = (Invoke-RestMethod 'http://127.0.0.1:47833/v1/models' -Headers $headers).data
$models | Select-Object id,name
```

将列表中的 `id` 填入客户端的 `model`。账号池只使用当前授权账号的官方模型目录；服务把客户端传入的历史消息作为文本交给新建的工作会话。客户端请求中断后，已经创建的上游工作任务仍可能继续运行。[官方授权流程](https://open.doubao.com/document/store-app-development/development-configuration/authenticate-and-authorize/get-authorization-code.md) · [官方模型目录](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/model/list.md)

## 启动桌面模式

需要 Windows、Node.js 22 或更高版本，以及一个已登录的豆包桌面窗口。项目使用 Node 标准库和 Windows 自带的 .NET Framework 编译器。以下命令在项目目录中运行。

1. 在豆包中打开要接入的对话，选好对话模式，将窗口还原并清空未发送的草稿。建议为代理单独留一个会话。
2. 在 PowerShell 运行 `node app.mjs autobind`。如需手选控件，运行 `node app.mjs calibrate`，按终端提示用鼠标指向目标并按指定功能键。用 `node app.mjs status` 检查绑定。
3. 运行 `node app.mjs start`，保持进程运行。在另一个终端运行 `node app.mjs key` 查看客户端密钥。

| 客户端设置 | 填写值 |
| --- | --- |
| 接口类型 | OpenAI 兼容 / Chat Completions |
| Base URL | `http://127.0.0.1:47831/v1` |
| API Key | `node app.mjs key` 输出的值 |
| 模型 ID | 例如 `deepseek-v4.1-flash`，或使用 `doubao` 沿用当前选择 |

## 桌面模式的模型

客户端刷新模型列表时会读取 `GET /v1/models`。本地 ID 和对应菜单名称都可以作为请求的 `model`。账户可用的选项取决于当前工作版窗口。显式选择的型号需要在该窗口完成核对才能发送。

| 本地 ID | 豆包工作版菜单 |
| --- | --- |
| `doubao` | 沿用当前对话的选择 |
| `auto` | 自动 |
| `doubao-2.1-lite` | 豆包 2.1 Lite |
| `doubao-2.1-pro` | 豆包 2.1 Pro |
| `deepseek-v4.1-flash` | DeepSeek V4.1 Flash |
| `deepseek-v4-pro` | DeepSeek V4 Pro |
| `glm-5.4` | GLM 5.4 |
| `glm-5.3` | GLM 5.3 |
| `glm-5.3-flash` | GLM 5.3 Flash |
| `qwen-4-max` | Qwen 4 Max |
| `qwen-3.8-max` | Qwen 3.8 Max |
| `qwen-3.8-flash` | Qwen 3.8 Flash |
| `kimi-k3.1-pro` | Kimi K3.1 Pro |
| `kimi-k3.1-pro-high-speed` | Kimi K3.1 Pro 高速 |
| `kimi-k3` | Kimi K3 |
| `step-5` | Step 5 |
| `mimo-v2.6-pro` | MiMo V2.6 Pro |
| `mimo-v2.6-flash` | MiMo V2.6 Flash |

菜单和订阅权限随账号而变。桌面适配器在输入框工具栏显示所选型号后才发送消息。登录及向 `/chat/completion` 的网络请求都由工作版客户端处理。

## 发送一条消息

在项目目录中打开 PowerShell 7 执行以下示例。它会在绑定的豆包会话中留下一次问答。

```powershell
$key = (Get-Content -Raw .local/client-key.txt).Trim()
$headers = @{ Authorization = "Bearer $key" }
$body = @{
    model = 'deepseek-v4.1-flash'
    messages = @(@{ role = 'user'; content = '请只回复 OK' })
} | ConvertTo-Json -Depth 5
$reply = Invoke-RestMethod -Uri 'http://127.0.0.1:47831/v1/chat/completions' `
    -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' `
    -Body ([Text.Encoding]::UTF8.GetBytes($body))
$reply.choices[0].message.content
```

已有 Python OpenAI SDK 的项目可直接使用相同的地址和密钥。

```python
from pathlib import Path
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:47831/v1",
    api_key=Path(".local/client-key.txt").read_text().strip(),
    timeout=320.0,
    max_retries=0,
)
reply = client.chat.completions.create(
    model="mimo-v2.6-flash",
    messages=[{"role": "user", "content": "你好"}],
)
print(reply.choices[0].message.content)
```

## 桌面会话与接口行为

- `POST /v1/chat/completions` 支持文本消息和 `stream: true`。SSE 在桌面回答完成后发出完整文本、结束帧和 `[DONE]`。
- 所有请求共享这一个桌面会话，适合一个人使用。客户端新建聊天时，桌面窗口仍保留原有上下文。需要隔离时，在豆包里切换到专用对话并重新绑定。
- 单条用户消息直接续聊。客户端带上历史时，代理会识别上一轮已经提交的内容。新传入的历史和系统提示会作为普通文本交给桌面端。采样参数由桌面端控制。本项目提供文本聊天，未实现 Responses、文件上传和 OpenAI 工具调用。
- 一个窗口每次处理一条请求。并发调用返回 `409 desktop_busy`。客户端断开后，代理会等桌面本轮处理结束才接受下一条。超时后请先检查豆包窗口是否已经收到了问题，再决定是否重试。
- 服务只监听本机回环地址。密钥保存在项目内的 `.local/client-key.txt`。可用环境变量 `DOUBAO_PROXY_PORT` 设置监听端口，修改后重启服务。
- 适配器会在提交的文字末尾附上本轮唯一的起止标记，借此核对屏幕上的回答属于本次请求。返回给 API 客户端的文本已去掉标记。只收到半段回答或模型没有输出结束标记时，代理会报错。

## 验证与故障定位

运行 `node --test` 可测试本地 HTTP 接口、OAuth 回调、令牌存储及账号选择；远端响应使用测试替身。要验证桌面链路，请先检查 `node app.mjs status`，再发送上面的示例消息，同时观察豆包中出现新问题和对应回复。

遇到 `401` 时，核对客户端密钥。遇到 `503 desktop_unavailable` 时，根据返回的错误检查窗口、空白输入框和绑定。适配器可能将窗口切到前台。请保留窗口尺寸及对话，避免与适配器同时输入。若工作模式弹出审批，请在豆包中自行处理。
