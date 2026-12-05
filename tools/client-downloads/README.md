# 客户端安装包下载页

页面读取 VPS 当前已发布的版本和文件大小。点击「同步最新安装包」后，独立的后台进程查询公开仓库 `wy1009/polaris-local-first` 的 `2.0` 分支，选取 `server-clients.yml` 最近一次成功构建。关闭页面后任务继续，重新打开可查看进度。重复请求共享同一任务。

在「同步平台」里勾选需要的包并保存。同一台服务器共用一份选择，初始勾选 Mac Intel 和 iPhone 真机。保存后点击「同步最新安装包」才会发布这组文件。正在运行的同步沿用启动时的选择。GitHub 将 iPhone 真机和模拟器放在一个产物里，勾选其中任意一个会下载一次这个产物，只发布勾选的文件。

安装包的 ID、大小和 SHA-256 取自 GitHub Actions API。服务用公开的产物 ID 向 nightly.link 取得 GitHub 存储的临时下载地址，校验每个压缩包，再提取本次勾选的文件。只在全部成功后原子替换 `latest` 链接，然后清除旧版本。已发布平台的下载地址固定。GitHub 重跑同一构建时，通过产物 ID 和校验值识别新包。

## 北极星下载入口

在北极星服务器地址后打开 `/downloads/`。浏览器使用与北极星日志页相同的工作区账号和密码。已登录的客户端也可以使用自己的设备 Bearer 凭据。访问页面、同步状态、同步按钮和四个安装包都需要通过北极星验证。网页登录不会登记新设备。

北极星的 `WorkspaceLogin` 向 `POLARIS_SEREIN_WEB_INTERNAL_URL` 校验网页密码。当前 VPS 将共享的工作区密码校验值保存在 `/etc/polaris-trial/workspace-login.env`（root 所有，权限 0600）。Serein 网页服务通过 systemd 的 `LoadCredential=workspace-login:/etc/polaris-trial/workspace-login.env` 加载，`SEREIN_WEB_AUTH_FILE=%d/workspace-login` 指向该凭据。轮换工作区网页密码时，应更新这份配置并重启 Serein 网页服务。

当前 VPS 的下载页、Aru 和 Serein 网页使用同一账号。给备份网页登录服务设置 `ARU_POLARIS_DOWNLOAD_SESSION=1`，给北极星设置 `POLARIS_DOWNLOAD_BROWSER_SESSION_URL=http://127.0.0.1:19148/_internal/aru-web-session`，再加载本目录的 Caddy 配置。浏览器沿用已有会话的剩余有效期，首次登录有效期为 30 天。下载专用 Cookie 的路径是 `/polaris-trial/downloads`，安装包、状态和同步请求都先由北极星向签发服务验证。仅在两个服务使用同一账号并同步轮换密码时启用。

给北极星服务设置 `POLARIS_CLIENT_DOWNLOAD_PAGE_DIR`，指向包含 `index.html`、`app.js` 的目录。示例安装目录是 `/opt/polaris-client-downloads`。在 Caddy 转发北极星 API 的同一个 `handle_path` 块内导入相邻的 `downloads.caddy`。其中的端口应与北极星 API 监听端口一致。页面和脚本由北极星返回。Caddy 在转发同步请求和提供文件前，先向北极星的 `/downloads/authorize` 核验权限。安装包由 Caddy 直接传输，支持断点续传。

后台同步进程使用 Python 3.11 标准库和 systemd Unix socket。在 `/opt/polaris-client-downloads` 安装 `server.py` 和 `mirror.py`，将相邻的 socket 和 service 单元安装到 systemd。在 `/etc/polaris-client-downloads.env` 设置 `POLARIS_DOWNLOAD_ORIGIN` 为页面的 HTTPS 源（含协议和非默认端口）。启动 `client-downloads.socket` 后，systemd 会按需启动进程。前端使用同源 POST 触发同步，进程接收 `/status`、`/selection` 和 `/sync`，并检查同步请求的 Origin 和 `X-Polaris-Sync` 标头。

运行用户为 `polaris-download`。数据目录 `/var/lib/polaris-client-builds` 和子目录 `versions` 的属主为该用户、属组为 `caddy`、权限为 `2750`，使文件服务器能够读取新包。沿用旧下载目录时，服务用户还需要能读取旧版的 `revision.txt`、写入 `mirror.lock`，并能在替换后清理旧构建目录。

`python3 -m unittest discover -s tools/client-downloads` 验证成功替换、重复同步、校验失败及旧包保留。
