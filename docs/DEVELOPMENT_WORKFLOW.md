# 开发与交付

普通任务在工作区完成修改、通过相应检查并报告结果即可。检查范围和独立审查条件以 [AGENTS.md](../AGENTS.md) 为准。只有交付目标包含合入主线时，才走一个 PR，等必需的 `ci-required` 通过、讨论解决、基线符合保护要求后合并。保持分支保护对管理员同样生效，禁止强推或绕过保护。

## 本地检查与服务器

优先复用本地已就绪的 Node `24.19.0` 和 pnpm `11.7.0`，或使用本次 PR 已覆盖同一改动的 CI 结果。文档只需静态检查。浏览器回归选受影响的用例：

```sh
bash scripts/run-server-e2e.sh <spec> [-g <test>]
```

macOS 使用已安装的浏览器。缺少所需浏览器时，使用对应 PR CI 或开发服务器。Linux 脚本使用预建的共享锁 `/run/lock/zhiye-e2e.lock`，保留该锁。

需要开发服务器时，通过 `ssh -i /Users/sarainoq/Documents/settings/key1.pem root@123.207.203.208` 连接。为本任务选一个新的 `/root/dev/zhiye-<task>` 目录，用 `bash scripts/sync-to-campus.sh <user@host> <isolated-directory>` 同步。排除 Git 元数据、凭据、依赖、构建产物和本地数据。

## 明确要求发布时

- 正式发布按需通过 `validation:release` 标签、发布 tag 或 `full_validation=true` 启用全量验收。macOS 产物在受控 macOS runner 验证。AMO 签名使用仓库根目录的 `bash scripts/sign-firefox-unlisted.sh`，按提示输入凭据。签名产物和凭据留在 Git 与日志之外。详见 [Firefox 发布说明](FIREFOX_AMO.md)。
- Cloudflare 仅发布已通过 CI 的准确主线提交。沿用生产配置、受保护的 `cloudflare-production` 环境、固定主机指纹及无 sudo 的 `zhiye-ci`。执行 `bash scripts/server-release.sh <private-request.json>`，由脚本负责安装、构建、暂存、dry-run、发布和 smoke。复用通过的检查，不手工重复各阶段。启用生产自动部署需要单独授权并核对主线与线上源码。
- 保留现有 Access 域名、数据库、存储、队列和浏览器资源。已发布迁移不可修改；高风险迁移通过 `cloudflare-manual-migration` 对具体 SHA 审批，重试保留待处理风险。遇到漂移或迁移阻塞时停止，禁止重建资源或手动回滚数据。
- 遇到 `fetch failed`，读取该次 `evidence.json` 和 `/srv/zhiye-delivery/state/last-success.json`，确认失败端点与恢复状态。若为 `previous-pair-restored`，当前在线的是上一对 Worker。端点恢复后，在同一运行目录重建私有请求，执行一次 `bash scripts/server-release.sh --publish-only <private-request.json>`。该命令持有生产锁，复用原构建，仅重跑 plan、staging、publish。若为 `manual-required`、端点持续不可用或重试失败，停止并报告。
- 记录源码、Worker 版本、迁移或恢复结果及 smoke 结果，保护凭据并清理私有请求。登录态业务验收单独记录。发布证据使用 Actions 摘要和 artifact，正式发布或重要事故才更新 Git 证据文档。

### X 推文视频

如果发布证据停在 `live-download-outcome`，先看 `workerStage`、`workerCode` 和可用的 `upstreamStatus`。公开嵌入接口返回 401/403 表示该请求未获准，不等于 MP4 下载失败或推文不存在。可由管理员为 **clip Worker** 配置 Cloudflare Secret `X_VIDEO_API_BEARER_TOKEN`，使用具备 Post Lookup 权限和额度的 X Developer 应用。配置后，视频任务通过 [X API v2 Post Lookup](https://docs.x.com/x-api/posts/get-post-by-id) 获取该推文自己的媒体清单，再从 X CDN 下载；令牌仅发给官方 API。未配置时继续使用公开嵌入接口。官方 API 可能按量收费，请先确认额度和消费上限；不要把令牌写入仓库、变量明文或聊天。
