# 升级到 Lylflow 0.2.0

0.2.0 替换 Eli 服务为固定 dsh-kb Client 和项目 API，移除 `ctx.eliKb`。需求来源扩展 API、`ctx.storage.form('lylflow')` 保留。Host Loader 行使用包根 `dsh-lylflow`，原行 ID `lylflow` 不变。

1. 停止旧 Host，备份具名 profile 配置和两个根目录。不要在 SQLite 正在写入时只复制主数据库文件。
2. 安装新包，补齐示例配置。管理界面缺省关闭，开启需显式 local-owner/singleOwner 和 loopback 监听。保留一个 worktree 服务，禁用独立 dsh-kb Host 和旧 Eli 行。
3. 启动先取得根锁。数据库升级前生成一致的 `lylflow.sqlite.v1-backup.sqlite`，保存旧配置为 `config.v1-backup.json`；备份失败不升级。模式版本单调升至 2，旧包拒绝打开。
4. 旧项目 layout 1 保持可读、禁止写入。执行 `/wiki-migrate owner/repository` 检查规划，再加 `--apply` 提交后台任务。用 `/wiki-migrate-status run-id` 查询检查点。
5. 迁移先保存数据库与文件副本，再分页复制到 `<wikiRoot>/projects/repo-<id>`。源变化、目标差异或 junction 均阻塞，不覆盖人工修改、不删除旧目录。最终核对清单和摘要后切换 layout 2。
6. 检查界面、目录、编辑和检索，等待当前世代索引后启用需求入口。需要安装依赖的仓库显式配置 `checks.prepare`，验收检出不继承开发环境。

回退时停止新 Host，保留新布局和 v2 数据库及其 WAL 的完整副本。在独立恢复目录放回升级前 v1 数据库、旧 profile 与原旧布局，再启动 0.1.1。迁移期间生成的 v2 备份不能替代升级前 v1 备份，新版本产生的数据不能交给旧包解释。

独占模式要求停止外部直接编辑；需要直接编辑时使用默认 `exclusiveWiki: false`，根据冲突界面保存选定全文后确认摘要。远程、多用户、反向代理和 host-owner 管理访问不在本版本范围。
