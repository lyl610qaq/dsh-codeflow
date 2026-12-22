---
description: "Lylflow 0.2.1 在 Windows 上的 GitHub 公网 Webhook 与原生桌面交互验收步骤、判定及证据要求。"
kind: user-guide
---

# GitHub 公网 Webhook 与原生桌面验收手册

以下原始步骤针对旧版。使用 [SQLite v6 事件模式](../upgrade-guide/github-webhooks/guide.md)时，另按[切换验收矩阵](../superpowers/plans/2026-12-22-github-webhooks/03-acceptance.md)记录重复投递、停机重投和静默期间的 GitHub 请求数。使用真实 GitHub GUID 及 application/json，重复投递应返回 200。

适用版本：Lylflow 0.2.1、Windows 安装版 DSH 0.2.2-rc.5。操作对象是一次性仓库 `lyl610qaq/test-dsh`。本手册提供待执行的验收步骤，不表示公网入口或原生桌面用例已经通过。已完成的真实模型、PR、人工合并、Wiki 与硅基流动验证见[真实服务联调记录](real-services-2026-12-02.md)。

## 1. 验收目标与环境

两项验收分别记录结果：公网链路证明事件由 GitHub 主动发出并到达插件；桌面链路证明安装版 DSH 的实际窗口能够完成知识库操作。宣称“公网到桌面的整条链路通过”时，两者必须指向同一 Host 和业务数据，以同一个任务 ID 串联证据。

| 项目 | 当前值或要求 |
| --- | --- |
| 仓库 | `lyl610qaq/test-dsh`，repoId/projectId 为 `1475550325`，目标分支 main |
| 需求触发 | 已打开的 Issue 新增 `dsh:implement` 标签 |
| Webhook 路径 | `/lylflow/github` |
| 签名密钥引用 | `LYLFLOW_WEBHOOK_SECRET`，不是 GitHub Token |
| GitHub 凭据引用 | `LYLFLOW_GITHUB_TOKEN` |
| 嵌入 | 硅基流动 `Qwen/Qwen3-Embedding-0.6B`，1024 维，引用 `LYLFLOW_EMBEDDING_KEY` |
| 原生应用 | `C:/computerSoftware/dsh/DeepSeek Harness.exe` |
| 桌面配置 | `C:/Users/13211/.dsh/profiles/desktop/cordis.patch.yml` |
| 桌面业务数据 | `C:/Users/13211/.dsh/lylflow` 与 `C:/Users/13211/.dsh/lylflow-knowledge` |
| 后台验收 profile | `lylflow-live-validation`，loopback 端口 63383，使用独立验收数据 |
| 管理界面访问 | `wikiWeb.access: local-owner`、`singleOwner: true`，Host 绑定 `127.0.0.1` |

开始前正常退出将要测试的 Host，备份该 profile 配置、dataRoot 和 wikiRoot；停写后复制整个业务目录，不能只复制一个正在写入的 SQLite 主文件而遗漏 WAL。备份留在本机。截图和交付证据不得包含凭据文件内容、Authorization 请求头、启动认证 URL 的 token 或隧道凭据。

每次选择一个 profile 作为事件接收方。两个 Host 不能占用同一 dataRoot/wikiRoot；后台验收库里的页面不会自动出现在桌面的独立知识目录中。桌面双击启动前，退出原有实例，并检查启动环境没有残留 `ELECTRON_RUN_AS_NODE=1` 或指向隔离目录的 DSH_HOME。

需要项目切换与跨项目隔离用例时，另准备一个一次性仓库并加入 repositories，使用不同 repoId、localPath 和知识项目。两个来源映射同一个 repoId 不算两个项目；只有一个项目时，该用例记“未验收”。

## 2. 启动接收方

单独做公网验收时，可以使用已经创建的后台 profile。以下命令已用于本机后台验证，运行后保持终端开启：

```powershell
$env:DSH_HOME = 'C:/Users/13211/.dsh'
& 'C:/computerSoftware/dsh/resources/runtime/cli/bin/dsh.cmd' --profile lylflow-live-validation --no-open
```

看到本地监听地址后记录端口，但不要把带 token 的完整启动 URL 放进截图。终端退出后监听器也会停止。正常停止用 Ctrl+C。

同时验收原生桌面时，改为正常启动桌面应用，并从该实例的日志或开发工具确认实际 Host 端口。桌面配置当前只固定 host，没有固定端口，不能假设桌面也使用 63383。公网入口必须转发到实际接收方端口；需要切换时先停止旧接收方并更新转发配置。

## 3. 建立仅接收 Webhook 的公网入口

### 3.1 必须满足的转发规则

公网域名示例为 `webhook.example.com`，执行时必须换成自己的 HTTPS 域名：

```text
GitHub → https://webhook.example.com/lylflow/github
       → 本机接收方 http://127.0.0.1:实际端口/lylflow/github

原生 DSH → 本机知识库管理 API
公网其他路径 → 404
```

只转发这个精确路径，不给整个 DSH 网站或 `/dsh-kb/api` 建立公网通配转发。请求正文必须保持原始字节；保留 `X-GitHub-Event`、`X-GitHub-Delivery` 和 `X-Hub-Signature-256`，不要解析后重写 JSON。入口不能要求 GitHub 完成人机挑战、交互登录或跳转认证。

### 3.2 Cloudflare 命名隧道示例

已有反向代理时可按上一节配置，不必再加隧道。以下示例适合使用 Cloudflare 托管域名的操作者，需要先按[官方教程](https://developers.cloudflare.com/tunnel/get-started/)安装 cloudflared、登录账户并建立命名隧道及 DNS 路由。本机没有执行过这套公网部署命令，域名、隧道 UUID、凭据路径必须由操作者填写。

将下列内容保存为 `C:/Users/13211/.cloudflared/lylflow-acceptance.yml`。示例接收方是后台验收 profile；连接桌面 Host 时替换端口：

```yaml
tunnel: YOUR_TUNNEL_UUID
credentials-file: C:/Users/13211/.cloudflared/YOUR_TUNNEL_UUID.json
ingress:
  - hostname: webhook.example.com
    path: ^/lylflow/github$
    service: http://127.0.0.1:63383
  - service: http_status:404
```

检查规则后运行隧道：

```powershell
cloudflared tunnel --config C:/Users/13211/.cloudflared/lylflow-acceptance.yml ingress validate
cloudflared tunnel --config C:/Users/13211/.cloudflared/lylflow-acceptance.yml ingress rule https://webhook.example.com/lylflow/github
cloudflared tunnel --config C:/Users/13211/.cloudflared/lylflow-acceptance.yml ingress rule https://webhook.example.com/dsh-kb/api/kbs
cloudflared tunnel --config C:/Users/13211/.cloudflared/lylflow-acceptance.yml run YOUR_TUNNEL_UUID
```

通过标准：Webhook URL 匹配本机服务，管理 API URL 匹配末尾 404 规则。路径匹配和末尾规则依据 [Cloudflare 配置文档](https://developers.cloudflare.com/tunnel/features/locally-managed-tunnels/configuration-file/)。命令规则检查不能代替下一步的真实公网请求。

### 3.3 从公网检查入口范围

用能访问公网的客户端执行，域名替换成实际值：

```powershell
curl.exe -sS -o NUL -w "%{http_code}\n" -X POST https://webhook.example.com/lylflow/github -H "Content-Type: application/json" --data-binary "{}"
curl.exe -sS -o NUL -w "%{http_code}\n" https://webhook.example.com/
curl.exe -sS -o NUL -w "%{http_code}\n" https://webhook.example.com/dsh-kb/api/kbs
```

预期依次为 401、404、404。第一个请求缺少签名，插件必须拒绝且不新增任务；后两个请求必须由公网路由拒绝，不能返回 DSH 页面或管理数据。Webhook 路径的 GET 返回 405 也不能证明签名投递成功。若出现 302 登录跳转、挑战页或隧道通用 HTML 错误页，先修复入口再继续。

## 4. 在 GitHub 设置并验收自动投递

### 4.1 创建仓库 Webhook

用有仓库管理权限的账号打开 [test-dsh 的 Webhooks 设置](https://github.com/lyl610qaq/test-dsh/settings/hooks)，选择 Add webhook：

| 字段 | 填写内容 |
| --- | --- |
| Payload URL | `https://实际域名/lylflow/github` |
| Content type | `application/json` |
| Secret | 本机凭据中 LYLFLOW_WEBHOOK_SECRET 的实际值，由操作者本地复制 |
| SSL verification | 保持启用 |
| Events | Let me select individual events，仅选择 Issues、Pull requests |
| Active | 勾选 |

保存后到 Recent deliveries 查看 GitHub 的 ping；本插件接受签名后忽略 ping，预期 204 且没有需求任务。创建过程见 [GitHub 官方说明](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks)。Webhook Secret 与 API Token 是两个不同值，不能互相代替。

### 4.2 公网用例

新建一条专用 Issue，例如“公网验收-日期时间：增加 decrement(value, step=1)”，明确返回 value-step、支持正数/零/负数步长、沿用现有 ESM 和测试习惯、不增加依赖。用新 Issue，不能重用已经完成的 #1 来期待生成第二个任务。先不加触发标签，再由 GitHub 网页添加 `dsh:implement`。

| 编号 | 操作 | 必须观察到的结果 | 证据 |
| --- | --- | --- | --- |
| W01 | 创建未打标签的 Issue | Issues/opened 投递为 204，不因 opened 自动实现 | delivery GUID、action、HTTP 状态 |
| W02 | 添加 dsh:implement 标签 | GitHub 自动产生 issues/labeled 投递；10 秒内 202，后台出现持久任务 | GitHub Recent deliveries 的请求/响应及任务 ID |
| W03 | 在 GitHub 点击该 delivery 的 Redeliver | 仍返回 202，保持同一任务；不增加重复 PR | 同一 GUID 的重投记录、同一任务 ID、PR 数量 |
| W04 | 等待后台实现和独立检查 | 编译与单测通过后出现唯一草稿 PR，任务进入 awaiting_merge；PR head 与 evidence.verification.commit 一致 | PR URL、head SHA、检查结果 |
| W05 | 审核并 Ready for review，再人工合并 | GitHub 的 pull_request/closed 投递为 202；权威 PR 查询确认 merged；任务完成 Wiki 与索引后为 completed | 合并 delivery GUID、merge SHA、页面 ID、摘要、向量模型/维度 |
| W06 | 正常停止接收方后，对 W02 的 delivery 再投一次；恢复接收方后重投 | 停机时投递失败；恢复后 202，原任务身份和已写知识不重复 | 失败及恢复投递、同一任务和页面 |
| W07 | 保存一次已授权需求的同内容请求，但将签名替换为 64 个 0 后发送 | 401；不新增任务、不改变已有知识 | 请求头字段名、状态、任务前后数量；不保存真实签名或密钥 |

W02 的发起者必须是 GitHub，不能用本机脚本签名 POST 代替。W05 必须记录真实 delivery 的结果：插件也会轮询 PR，所以即使知识完成，也不能据此倒推公网合并事件已送达。202 仅表示事件受理，不能当作编译、PR 或知识完成。

GitHub 要求快速返回 2xx，建议在 10 秒内响应；慢模型工作在受理之后执行。GitHub 不会自动重试失败的 delivery，应在恢复后通过 Recent deliveries 手动重投当前可用记录；当前官方文档的重投窗口是过去 3 天。[响应与重投原则](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks)、[重投操作](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)。

查看任务可在已授权管理 Session 使用 `/lylflow-status 任务ID`。命令只注册到 operatorSessionIds 指定的真实 Session；新建会话不会自动获得权限。找不到命令时核对当前 Session ID 并更新该列表，不要据此判定事件未到达。

## 5. 原生桌面完整交互

正常启动安装版 DSH，在实际 Electron 窗口执行以下用例，并记录截图或录像。普通浏览器访问 Web profile、运行 app.asar 挂载脚本，都不能代替原生交互验收。

首次打开桌面知识库为空时，先选择 test-dsh 并初始化，这是独立正式目录的正常状态。不要把后台验收库的 SQLite 单独拷入桌面目录来制造已有内容。除初始化外，写入、删除和恢复用例只操作带“验收-日期时间”标记的一次性页面。

| 编号 | 操作 | 通过标准 |
| --- | --- | --- |
| D01 | 打开插件页和“知识库”侧栏 | Lylflow 组件正常；入口可点开，能选中配置项目，无空白页或重复路由错误 |
| D02 | 点击“初始化 Wiki”，等待完成，再重复请求 | 显示任务与进度，生成配置文档页面；活动任务重复请求不新增任务；完成后再次初始化不会无故复制页面 |
| D03 | 浏览目录、展开子目录、阅读正文，关闭面板后重开 | 目录和正文匹配当前项目，标题、代码块、中文、来源可读，没有依赖上一轮面板状态才能显示 |
| D04 | 选择另一个配置仓库，再切回 test-dsh | 同名页面和检索结果不串库；加载较慢时快速切换，迟到响应不覆盖当前项目 |
| D05 | 在一次性页面编辑加入标记，保存并重开 | 原生输入可用；保存期间草稿不被覆盖；重开内容仍在，修订摘要变化，索引状态随后更新 |
| D06 | 在同一 Host 的两个已认证编辑客户端读取同一页，先后保存不同内容 | 后保存的旧修订得到冲突，保留输入和候选；先保存的正文不被静默覆盖。至少一个客户端为原生窗口 |
| D07 | 打开“历史”，查看旧版本，再恢复 | 能看到实际不同版本；恢复前核对目标当前修订，恢复后正文正确；历史保留，不因恢复而丢失追踪 |
| D08 | 在“回收站”删除并还原一次性页面 | 删除后正文不再可读；回收站存在该页；还原后内容一致，索引最终可用。不要使用清空全部来测试 |
| D09 | 编辑项目 schema/约定，保存并重开 | 中文输入、保存提示和持久化正确；只作用于当前项目。用例结束恢复原约定 |
| D10 | 通过原生文件选择器取消一次，再上传 UTF-8 .md 素材并重复上传 | 取消不新增任务；成功后可看 raw 与编译任务；相同文件字节和名称重投不重复编译；正文完成后可检索 |
| D11 | 上传不允许的扩展名或超过配置大小的文件 | 明确拒绝；面板保持可用，不出现假成功或无限加载；原有页面完整 |
| D12 | 对有来源证据的一次性页面提交反馈，分别测试记录和自动处理 | 记录型反馈归档到所属项目；自动反馈有任务进度，成功后更新正确修订；来源不足时明确拒绝自动处理 |
| D13 | 暂停素材队列，上传新素材，再恢复 | 新素材等待，恢复后继续且只执行一次。暂停只针对素材/反馈队列，不应据此期待中止所有需求或已经执行中的阶段 |
| D14 | 搜索验收标记；准备超过 pageRows 的素材后继续加载目录、搜索、历史或队列 | 能访问后续页，无重复/遗漏/项目串用；一页可见不能代替分页验收。UI 搜索命中不单独证明真实向量召回 |
| D15 | 将窗口缩窄、滚动，用中文输入法和键盘操作对话框 | 正文和操作可访问，不遮挡保存/取消；关闭对话框后焦点可继续操作；文件选择器和确认框可正常返回 |
| D16 | 正常退出 DSH，确认 Host 退出，再重新打开 | 页面、编辑、历史、队列和已完成任务保留；无悬挂根锁、异常重复任务或旧进程占用 |

D06 需要两个客户端连接同一个 Host；不能启动第二个 Host 抢占同一数据目录。若当前桌面没有可用的第二客户端入口，则记录“未验收”，不要用已有自动化回归代替。若使用外部编辑模式 `exclusiveWiki=false`，已有页面保存可能转为候选；应另外用隔离测试库验收候选决议，不能把它当作独占模式下直接编辑通过。

分页测试可以只在专用验收 profile 将 limits.pageRows 临时设为 2，重启后使用至少 3 条素材或历史记录，避免为了翻页创建大量模型任务；结束后恢复原配置。

### 索引失败与恢复用例 D17

只在一次性验收 profile 中，将 embedding.credentialRef 临时指向一个专用的、已配置假值的测试引用，不能改掉现有真实密钥。重启同一 Host 和业务目录后上传小素材，观察模型生成正文后索引失败：页面仍可阅读，状态说明索引未完成，任务不得提前记为 completed。恢复真实凭据引用并重启同一数据根，等待后台重试；页面 ID 不变，最终只有当前摘要与世代的有效向量，任务完成。记录配置备份、失败状态及恢复结果，不记录密钥。

### 公网到原生窗口的关联用例 D18

若第 4 节使用后台 profile 执行，先把公网路径转发到桌面实际 Host，再用一条全新的有标签 Issue 重做 W02–W05。在原生窗口核对同一任务 ID、同一个 PR、同一个合并后页面以及重新打开后的正文。能在浏览器看到后台验收库，不算桌面中的同一条链路通过。

## 6. 常见失败与处理

| 现象 | 优先检查 | 恢复方式 |
| --- | --- | --- |
| GitHub ping 为 204 | 这是未处理事件的正常响应 | 继续验证 issues/labeled，不能把 ping 当作业务完成 |
| labeled 为 204 | Issue 是否 open、标签是否精确匹配、repoId 与 sourceIds 映射 | 修正映射后在 GitHub 重投；只编辑正文不会重新触发一条新实现 |
| 401 | Secret 是否等于本机引用的值、签名头和原始字节是否保留 | 修复签名配置；不要关闭验签 |
| 404/405 | 域名、精确路径、请求方法及实际接收方端口 | Webhook 使用 POST；其他公网路径 404 属于预期 |
| 413 | maxBody 与正文大小 | 缩小测试事件或按部署预算调整配置，不能无界放大限制 |
| 502/503、投递超时 | Host/隧道是否运行、过载、持久化或源站连接失败 | 看接收方日志，恢复后手动重投；不连续盲目加并发 |
| 草稿 PR 不能合并 | PR 是否仍为 Draft | 审核后 Ready for review，再确认合并 |
| 单测 Win32 2 或 spawn EPERM | Windows 执行入口与测试 runner 子进程 | 当前 test-dsh 已配置显式 Node/npm CLI 和同进程测试；其他项目需单独选择能保留其测试语义的命令，不能跳过测试或关闭沙箱 |
| 任务曾失败、后来检查已通过 | 旧 error 字段可能保留历史诊断 | 用当前 state 和 evidence.verification 判断最新结果；对照 SHA 与配置摘要 |
| 管理 API 403 或页面为空 | 访问的 Host/profile、认证、local-owner 与 loopback、是否经过代理 | 管理界面回到本机；只代理 Webhook，不通过公网代理管理 API |
| 插件异常、重复入口或根锁 | 缺少配置/服务、独立旧 Wiki Host、第二个进程占用数据根 | 先读组件错误并停止重复实例；不要删除数据库或锁文件强行继续 |
| 正文已更新但索引未完成 | 凭据、额度、嵌入模型与维度、持久索引任务 | 保留正文和任务，修复后继续；不要清库来消除失败 |

## 7. 记录、判定与收尾

每个用例填写“通过 / 失败 / 未验收 / 不适用”，附理由和证据位置；不适用也不能计为通过。公网与原生桌面分别给结论，只有 D18 有完整证据时才声明两者已串成同一条链路。

### 7.1 只读核验任务与当前向量

以下 PowerShell 命令只读 SQLite，不输出密钥或正文。将最后一行的数据库路径换成实际接收方 dataRoot 下的 lylflow.sqlite，把 TASK_ID 换成已合并需求的任务 ID；不能填 PR 编号或 Issue 编号。要求本机 Node 支持 node:sqlite。

```powershell
@'
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(process.argv[2], { readOnly: true })
try {
  const get = (collection, id) => {
    const row = db.prepare('SELECT value FROM records WHERE collection=? AND id=?').get(collection, id)
    return row ? JSON.parse(row.value) : undefined
  }
  const task = get('tasks', process.argv[3])
  if (!task) throw new Error('Task not found: check the profile, database and task ID')
  const pages = (task.evidence.pages ?? []).map(id => {
    const page = get('pages:' + task.target.repoId, id)
    const vector = get('vectors:' + task.target.repoId, id)
    const current = !!page && !!vector && !page.pending && !get('wiki-index', id)
      && page.digest === vector.digest && page.generation === vector.generation
      && vector.model === process.argv[4] && vector.vector.length === Number(process.argv[5])
    return { id, digest: page?.digest, generation: page?.generation,
      model: vector?.model, dimensions: vector?.vector.length, current }
  })
  const passed = task.state === 'completed' && pages.length > 0 && pages.every(p => p.current)
  console.log(JSON.stringify({ taskId: task.id, state: task.state, merge: task.evidence.merge, pages, passed }, null, 2))
  if (!passed) process.exitCode = 1
} finally {
  db.close()
}
'@ | & 'C:/computerSoftware/node/node.exe' --input-type=module - 'C:/Users/13211/.dsh/lylflow/lylflow.sqlite' 'TASK_ID' 'Qwen/Qwen3-Embedding-0.6B' 1024
```

通过标准为 passed=true、任务 completed、每页 current=true，模型和维度与实际配置一致。该检查证明数据库中当前索引的身份；正文文件与摘要核对、真实语义召回和下一需求的模型输入引用仍需结合联调证据。后续只读需求可要求先总结已合并行为并询问尚未确认的产品细节，检查其 worktree 包含 merge SHA，持久 user/message 含页面 ID、摘要与合并引用；不要把刻意要求澄清的任务当作实现失败。

### 7.2 验收记录表

| 证据字段 | 填写值 |
| --- | --- |
| 执行人、开始/结束时间、时区 | 待填写 |
| DSH / Node / 插件版本 | 待填写 |
| profile、Host 端口、dataRoot/wikiRoot | 待填写 |
| 公网域名与路由配置（不含凭据） | 待填写 |
| Issue、delivery GUID、event/action、响应码与耗时 | 待填写 |
| 任务 ID、状态轨迹、子 Session ID | 待填写 |
| PR、verified head SHA、检查配置摘要、编译/单测结果 | 待填写 |
| merge SHA、Wiki 页面 ID/摘要/世代、向量模型/维度 | 待填写 |
| 下一需求基线、模型输入中的知识引用 | 待填写 |
| 原生截图/录像、故障复现与恢复记录 | 待填写 |
| W01–W07、D01–D18 的逐项结论 | 待填写 |

验收结束后停止临时隧道；临时 Webhook 在 GitHub 取消 Active。正常退出专用测试 Host，恢复用例修改过的约定和测试凭据引用，保留脱敏记录及业务数据供复查。需要长期监听时改为正式运维配置，明确开机启动、域名、密钥轮换与投递失败处理，不把临时终端一直开启当作长期可用性验收。
