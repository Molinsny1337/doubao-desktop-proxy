# 在 Linux 上运行豆包工作账号池

本例适用于使用 systemd 的 Linux 服务器。代理调用豆包工作官方 API，在服务器上监听 `127.0.0.1:47833`。电脑通过 SSH 隧道连接代理，也通过隧道完成首次浏览器授权。

## 安装服务

在服务器的项目目录执行以下命令。`/usr/bin/node --version` 应显示 v22 或更高版本。如 Node 安装在其他路径，请同步调整服务文件的 `ExecStart` 和下方 `proxyctl` 中的 Node 路径。

```sh
/usr/bin/node --version
id -u doubao-proxy >/dev/null 2>&1 || sudo useradd --system --user-group \
  --home-dir /var/lib/doubao-proxy --no-create-home --shell /usr/sbin/nologin doubao-proxy

sudo install -d -o root -g root -m 0755 /opt/doubao-desktop-proxy
sudo install -o root -g root -m 0644 ./*.mjs /opt/doubao-desktop-proxy/
sudo install -o root -g root -m 0644 deploy/doubao-proxy.service /etc/systemd/system/
sudo touch /etc/doubao-proxy.env
sudo chown root:root /etc/doubao-proxy.env
sudo chmod 0600 /etc/doubao-proxy.env
sudoedit /etc/doubao-proxy.env
```

在编辑器中填入应用凭据，保存以下三行。应用须已向目标用户开放，并获得 `doubao:model:read`、`doubao:session:create`、`doubao:session.event:read` 权限。长期运行时一并申请 `offline_access`。在应用后台登记回调地址 `http://127.0.0.1:47834/oauth/callback`。

```ini
DOUBAO_APP_ID=填写应用ID
DOUBAO_APP_SECRET=填写应用密钥
DOUBAO_NO_BROWSER=1
```

```sh
sudo systemd-analyze verify /etc/systemd/system/doubao-proxy.service
sudo systemctl daemon-reload
sudo systemctl enable --now doubao-proxy.service
sudo systemctl status doubao-proxy.service --no-pager
```

## 授权账号并连接客户端

在自己的电脑上打开 SSH 会话，将 `admin@server` 替换为实际的 SSH 登录名和主机。保持该会话打开。端口 `47833` 用于客户端访问，`47834` 用于接收浏览器的 OAuth 回调。

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:47833:127.0.0.1:47833 -L 127.0.0.1:47834:127.0.0.1:47834 admin@server
```

在刚打开的远端 shell 中定义并运行 `proxyctl`。它让 systemd 读取应用凭据，使用服务账号及同一状态目录处理登录、切换账号和生成客户端密钥。登录命令显示一次性授权链接，在自己电脑的浏览器中打开，核对账号并授权，等待远端命令报告成功。

```sh
proxyctl() {
  sudo systemd-run --quiet --wait --pipe --collect \
    --uid=doubao-proxy --gid=doubao-proxy \
    --working-directory=/opt/doubao-desktop-proxy \
    --property=EnvironmentFile=/etc/doubao-proxy.env \
    --property=UMask=0077 \
    --setenv=DOUBAO_STATE_DIR=/var/lib/doubao-proxy \
    /usr/bin/node /opt/doubao-desktop-proxy/app.mjs "$@"
}
proxyctl account login work
proxyctl account list
proxyctl account use work
```

在远端执行下列只读检查，返回的 `data[].id` 可直接填入客户端的模型字段。

```sh
proxyctl key | awk '{print "Authorization: Bearer " $0}' | \
  curl --fail --silent --show-error --header @- http://127.0.0.1:47833/v1/models
```

本机客户端选择 OpenAI 兼容的 Chat Completions，Base URL 填 `http://127.0.0.1:47833/v1`，API Key 填 `proxyctl key` 在远端终端显示的本地代理密钥。需要添加第二个账号时，运行 `proxyctl account login personal`，在浏览器中选择对应账号。发送请求时可用 `X-Doubao-Account` 指定别名，省略时使用默认账号。

服务配置更新后运行 `sudo systemctl restart doubao-proxy.service`。检查启动故障可运行 `sudo journalctl -u doubao-proxy.service -n 50 --no-pager`。账号库、配对加密密钥和客户端密钥都保存在 `/var/lib/doubao-proxy`。备份时把整个目录当作凭据保管，恢复到服务账号所有的目录，目录权限为 `0700`，凭据文件为 `0600`。
