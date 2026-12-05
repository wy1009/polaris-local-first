# 客户端安装包下载页

页面读取 VPS 当前可下载的版本和四个文件的大小。点击「同步最新安装包」后，独立的后台进程查询公开仓库 `wy1009/polaris-local-first` 的 `2.0` 分支，选取 `server-clients.yml` 最近一次成功构建。关闭页面后任务继续；重新打开可查看进度。重复请求共享同一任务。

安装包的 ID、大小和 SHA-256 取自 GitHub Actions API。服务用公开的产物 ID 向 nightly.link 取得 GitHub 存储的临时下载地址，校验每个压缩包，再提取白名单内的四个文件。只在全部成功后原子替换 `latest` 链接，然后清除旧版本。客户端原有的四条下载地址可以持续使用。GitHub 重跑同一构建时，通过产物 ID 和校验值识别新包。

## 接入现有下载入口

服务使用 Python 3.11 标准库和 systemd socket，在 `/opt/polaris-client-downloads` 读取 `server.py`、`mirror.py`、`index.html`、`app.js`。将相邻的 socket 和 service 单元安装到 systemd，并在 `/etc/polaris-client-downloads.env` 设置 `POLARIS_DOWNLOAD_ORIGIN` 为页面的 HTTPS 源（含协议和非默认端口）。

运行用户为 `polaris-download`。数据目录 `/var/lib/polaris-client-builds` 和子目录 `versions` 的属主为该用户、属组为 `caddy`、权限为 `2750`，使文件服务器能够读取新包。沿用旧下载目录时，服务用户还需要能读取旧版的 `revision.txt`、写入 `mirror.lock`，并能在替换后清理旧构建目录。

将入口规范化为以斜杠结尾的 URL。在现有 HTTPS 登录保护之后，将去掉入口前缀的 `/`、`/app.js`、`/status` 和 `/sync` 转发至 `unix//run/polaris-client-downloads.sock`，移除上游请求的 Cookie 和 Authorization。四个包沿用已认证的静态文件路由，根目录为 `/var/lib/polaris-client-builds/latest`，支持 Range 和附件下载。前端使用同源 POST 触发同步，服务检查请求的 Origin 和 `X-Polaris-Sync` 标头。启动 `client-downloads.socket` 后由 systemd 按需启动下载服务。

`python3 -m unittest discover -s tools/client-downloads` 验证成功替换、重复同步、校验失败及旧包保留。
