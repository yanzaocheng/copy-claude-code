# 独立远程控制台中继

这是 `claude-pro web` 的公网入口，不是模型网关，也不是两台配对电脑互发任务用的设备中转。客户端仍然只在本机回环地址提供控制台。浏览器 → HTTPS 反代 → 本服务 → 本机主动建立的 WebSocket → 本机密码登录。中继终止 TLS、转发登录和会话内容，**只连接你信任的运营方**。服务器不需要模型账号、API Key、`codex-gateway` 代码、数据库或进程。

## 从零运行

服务端需要 Node.js 24+、一个可持久化的私有目录、域名和 HTTPS。示例用 `example.org` 表示你控制的域（也可以是专用子域）；控制地址固定为 `remote.example.org`，电脑地址为 `<前缀>.example.org`。多租户尽量用专用域，**不要在其他应用设置了父域 cookie 的域下开放给不受信任的租户**。服务进程完全信任同机反代；不要部署在不信任其他本地进程的主机上。

在检出的仓库内安装 `npm ci --omit=dev`，然后以专用系统用户执行（下面省略 `sudo -u claude-pro-remote`）。也可以使用安装本版本后附带的 `claude-pro-remote` 命令。假设状态目录已由该用户独占（Unix `0700`；Windows 用受限 ACL）。

```sh
R=/var/lib/claude-pro-remote
node bin/claude-pro-remote.js init --state "$R" --domain example.org
# 仅用于新域名。迁移已有名字请先看下面的 reserve / claim。
node bin/claude-pro-remote.js issue laptop --state "$R" --out "$R/laptop.delivery.json"
node bin/claude-pro-remote.js serve --state "$R" --port 8791
```

- `serve` 只监听 `127.0.0.1`，默认端口 `8791`。用 `curl --fail http://127.0.0.1:8791/healthz` 检查。以 [systemd 示例](claude-pro-remote.service) 在本机非特权账号下运行；按实际路径调整 Node 和仓库位置，并以服务用户检查该绝对路径的 `node --version` 至少为 24；示例不借用网关进程或 `/root` 私有目录下的 Node。
- HTTPS 和 WebSocket 必须都能转发。给 `remote.example.org` 和所用电脑域名配置 DNS，参考 [Caddy 示例](Caddyfile.example)。用具体站点做灰度；开放新域的任意前缀时才需要通配 DNS / 按需证书。反代要保留 Host，覆盖真实来源 IP，不记录 Authorization、Cookie 或消息体。仅对本机开放 `/internal/tunnel-ask`。
- 私下把交付文件的 `url` 和 `token` 给该组电脑的主人。在**本机**的「远程访问」页配置这两项、设置控制台密码后开启。不要在聊天、命令参数、日志或仓库粘贴 token。交付后安全移除明文交付文件。测试专用的 `http://127.0.0.1:<端口>` 控制地址不需要 TLS，不用于公网。
- 上述 token 是**隧道端**的凭据；相同 token 的电脑共享一个前缀和电脑选择页。每台电脑的网页密码依然只在本机校验。该凭据能在你的域名下挂接其他电脑，只应交给同一主人。
- 默认关闭自助修改前缀；需要时在确认完整预留名单后给 `serve` 加 `--allow-rename`。改名后的旧名字不转让给其他人。`rotate NAME --state "$R" --out 新文件` 换凭据（所有共用的电脑都要更换）；`revoke NAME --state "$R"` 吊销整组，不释放名字。管理命令只在服务器本地执行，没有公网注册或管理接口。
- 状态文件是 `console-relay.sqlite`，只保存地址归属、凭据摘要和连接标记，不存模型 Key 或网页密码。定期做一致性备份（SQLite `.backup` 或停服务后的完整目录快照），不要备份明文交付文件到共享位置。不要丢失或回滚到已吊销凭据仍有效的旧数据库；凭据遗失可 `rotate`。

## 托管域名：从 7bit.fun 迁到 market3.fun

`remote.market3.fun` 是电脑连接的控制地址，`yanzc.market3.fun` 是个人控制台。腾讯云 DNSPod 为这两个名称设置精确 A 记录；`market3.fun` 主站另有用途，不使用通配 DNS 或通配 Caddy 站点。服务单元 `claude-pro-market-relay.service` 只监听 `127.0.0.1:8817`，独享 `/var/lib/claude-pro-market-relay`；不使用模型网关的账号或数据库。

跨域迁移必须签发**新域名自己的凭据**，不可把旧令牌传给新域名。本机网页密码不需要重置；浏览器在新域名需要重新登录。先验证新域名只指向原电脑、匿名 `/api/ping` 返回 `401`，再停用两个旧地址；不要把带旧 Cookie、查询或请求体的流量重定向到新站点。以后为其他前缀开通时，先核实归属、签发凭据、添加该前缀单独的 DNS 和 HTTPS 路由；默认不能自助改名。

## 附：自建时如果要保留旧域名原址（与上述跨域迁移不同）

1. **旧版本保持运行**，记下旧程序版本、Caddy/DNS 配置和可恢复的数据备份。确认 `remote.7bit.fun` 没有提供其他服务、没有旧领取人；如果已占用，不要接管，先规划新的专用域。维持旧的控制台版本直到新中继和凭据准备好：新客户端不会回退，更不会向新中继发送原来的网关 Key。
2. 新服务用 `--domain 7bit.fun` 和独立的状态目录初始化。冻结旧系统的前缀签发/改名，或在切换窗口停写并同步最后的增量。用旧库**只读**导出完整前缀名单（一行一个，如 `SELECT handle FROM contact_handles ORDER BY handle;`），核对现有 DNS/Caddy 上其他站点和需要额外预留的名字。一份可还原的旧归属清单留在管理员手里，不要导入用户密码或网关 API Key。
   ```sh
   node bin/claude-pro-remote.js reserve --state "$R" --file legacy-names.txt
   # 线下核实原主人后，才认领原来预留的名字；预留不能被 issue 或改名占用。
   node bin/claude-pro-remote.js claim yanzc --state "$R" --out "$R/yanzc.delivery.json"
   ```
   整批预留是原子的，可重复执行。运营方内置保留名不会签发；若旧清单含有保留名或无法表示的名字，先人工核对冲突再迁移，不能静默分给其他人。不知道历史上释放过哪些名字时，保持 `--allow-rename` 关闭，仅管理员核实后签发。
3. 新服务和旧网关**并行**，先只把新控制地址 `remote.7bit.fun` 指到新端口，其他流量不变。在本机（不要只留远程登录这一种入口）更新客户端并配置新凭据；检查显示的主机名。可先用专门的测试前缀、临时配置目录试通整条链路。
4. 只把 **`yanzc.7bit.fun`** 的反代切到新端口。用未登录的浏览器验证先出现密码页，登录后能看到正确电脑，关闭/重启中继后能重连。期间不要动 `7bit.fun` 的模型 API 和其他显式站点。逐台迁移完毕，再切控制台通配路由和 Caddy 的按需证书 `ask`。不要把整个父域指向中继，也不要在尚有旧客户端时提前删除旧 ask。
5. 验证 `7bit.fun` 模型请求和无关域名仍正常，再下线网关旧的 **Web 控制台隧道**（旧版可清空 `CODEX_GW_TUNNEL_DOMAIN` 后重启；或应用移除旧实现的配套改动）。不需要下线整个模型网关。回滚时还原该域名反代、证书查询目标和原版本客户端/网关；不要删除任一方的原有数据。**更换客户端和换域名路由之间可能短暂不可用**，不能仅靠 DNS 变更完成迁移。
