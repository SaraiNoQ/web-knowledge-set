# Web 多人协作编辑（Dev）

## 方案选择

- [CodeMirror 6 collaboration](https://codemirror.net/examples/collab/) / [codemirror/collab](https://github.com/codemirror/collab) ：官方 OT（Operational Transformation），以一个中心版本序列处理增量，原生保持光标、撤销和本地未确认更新。织页已采用 CodeMirror 6 且文档以 D1 revision 管理，因此选用这一方案，不重复引入编辑器。
- [Yjs / y-codemirror.next](https://github.com/yjs/y-codemirror.next)：CRDT、awareness、独立撤销栈适合长期离线并编辑和分布式同步。本项目当前只有中心 D1，协作历史/备份还需维护 CRDT 与普通正文之间的同步；暂不选择。
- [Cloudflare Durable Objects WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)：规模扩大后可将每篇文档分发到独立协调对象，使用 Hibernation WebSocket 实时推送。在 Dev 阶段保持已部署 Worker + D1，同源 HTTP 小批量同步更容易审计及回滚，不新增公共域名、DO 资源和计费负担。

## 开启前提

默认**服务器和浏览器均关闭**。仅在单独的有 Access 保护的测试环境完成测试后启用服务端变量：

- COLLABORATION_DEV=true
- COLLABORATION_ACCESS_ISSUER=https://<team-name>.cloudflareaccess.com
- COLLABORATION_ACCESS_AUDIENCE=<Web Access application 64位十六进制 AUD>

迁移 0020_collaboration.sql 包含保护旧编辑路径的触发器，按既有发布策略属于 manual，必须对确切源码独立审核并显式批准迁移后应用；不要自动对生产环境执行。上述变量未写入生产配置。保持原站默认拒绝 Access 政策，不能开放 Worker 预览/公共地址或剪藏入口。官方[Access JWT 验证说明](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)与[静态资源路由限制](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#ctxaccess-limitations)：带 Static Assets 的 Worker 不一定获得 ctx.access，因此使用 jose 6.3.1 对每次协作请求进行配置固定 issuer/aud、RS256、签名、有效期和用户身份验证；拒绝匿名和服务令牌。客户端不能自行提交身份/标签。服务器只保存身份哈希与伪名，不返回真实邮箱。此应用目前仍是同一个 Access 保护的**单一共享知识库**，没有文档 ACL、邀请和多租户；仅允许已经被 Web Access 授权访问整个知识库的用户协作，不应把陌生用户加入现有 Access 策略。未部署或修改 Access 权限。

浏览器打开「设置 → 编辑与上传 → 实验功能」，选中多人协作编辑（Dev）。服务端配置未启用时不可打开。阅读一篇已保存的 Markdown 文章，点击「多人协作」即可进入协作对话框。对照模式及普通编辑器继续独立使用；协作对话框显示在线伪名、颜色、远端光标与选区。修改自动同步，退出时重新读取文章。多人协作中的撤销命令仅撤销本地操作。未确认内容可以下载 Markdown 副本作为恢复路径。

## 并发与可靠性

- 同一会话仅一个在飞请求。编辑及首轮选区发送约 300ms，空闲同步间隔 1s；网络错误指数退避 2–8s。短轮询不是逐帧 WebSocket。
- 每文最多 8 个活跃会话、45s 心跳过期、120s 协作保留锁、最近 256 个增量，单增量不超过128KiB、同步请求不超过256KiB、每批至多32项/响应8项。只处理本文 ready article；含 CR 的源文件需先规范为 LF。
- 每次同步由 D1 当前 version/revision 决定：版本落后先拉取更新，官方库自动映射未确认操作并重试；重复请求先拉取自己的已提交操作，不会重复插入。D1 批事务 CAS 验证 epoch/room/client/当前文档版本，正文、操作日志、历史快照和语义索引失效一起提交。普通文章写入、导入更新、标题更新、后台媒体修改、历史还原、删除等受数据库触发器的 active lease 保护，避免旧版正文覆盖协作数据。被保护的写入在 Worker 返回 409 COLLAB_ACTIVE；普通草稿仍保留。无活跃成员正常退出即删除协调记录；意外断线最长 120s 后释放锁，过期房间后续加入时清理。
- 所有普通读取、搜索、导出和备份仍使用已经确认的 cloud_documents Markdown 正文。协作记录、光标和在飞请求不进备份。每批有效正文保存写入常规历史（最近50份限制）。完整备份恢复会先更换 epoch 并使旧协作失效，旧文档删除级联清除协作数据。未同步内容不参与备份。禁用服务端开关后不再接受新操作，旧锁按超时释放。
- 断线期间可继续进行短时本地编辑；会话过期、历史窗超出、权限变化、验证或数据恢复冲突时停止自动写入，保持本地内容并提供下载副本，不自动以整篇文章覆盖服务器文档。长时间断网、强制关闭浏览器/崩溃的未确认文字没有持久离线队列；刷新/正常关闭触发浏览器未保存确认。当前 Dev 不包含离线合并、附件上传工具、多租户、匿名链接及高并发性能保证。
- 任何用户可以访问的页都必须经过既有 Access，无公开协作 Room URL。完整真实 Access 登录和多用户生产延迟尚需单独验证，不得只凭本地模拟宣称已上线。

## 测试

`node --import tsx --test --test-name-pattern="collaboration remains off" tests/cloud-api.test.ts`：两份独立 CodeMirror 状态从同一 revision 并发插入、重试丢失回执、确认远端光标和正文，两种签名身份、无授权/假 JWT/错误 aud/跨源/跨会话、普通 PATCH / SQL / 删除阻止与解除。常规 Playwright 已包含 collaboration 项目；单独使用 `pnpm exec playwright test -c playwright.collaboration.config.ts`，可选 PLAYWRIGHT_CHROMIUM_EXECUTABLE 指定本机浏览器。还需云端 API 回归、Worker dry-run。
