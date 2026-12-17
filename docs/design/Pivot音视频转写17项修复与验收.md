# v0.8.56 Pivot 音视频转写 17 项修复与验收

2026-12-17 · 本地源码与隔离测试环境

| 编号 | 改动 | 回归检查 |
| --- | --- | --- |
| 01 | 保存期间锁定修订正文、词条选项和操作，失败解除锁定并保留草稿。 | 延迟 PATCH，模拟版本冲突，检查输入与保存状态。 |
| 02 | 工作台返回、关闭、重新打开和跨工作区导航共用离开确认。强制退出账号或应用被关闭时清理原状态。 | 拒绝放弃后的草稿仍存在，强制挂起后清空。 |
| 03 | 内置模型加载期间延后领取，数据库持久保存等待次数和可领取时间，预热期间页面自动刷新能力。 | 隔离库验证等待、取消和耗尽。真实 FunASR 启动时任务保持排队，模型就绪后再次调度成功。 |
| 04 | 多声道按时间窗检查抵消，明显抵消时选取有效声道，识别和回听共用该音轨。 | 合成同相、反相、单侧和静音区间。真实普通话样例及左右反相版本导出文字相同，后者提示复核。 |
| 05 | 列表、详情、词表和能力查询分开管理请求序号。详情失败保留目标 ID 和刷新入口。 | 上传 A 和查看 B 交错回包，首次详情失败后原地刷新。 |
| 06 | 提交中的表单禁止重复上传、选择、拖放和改参数。能力刷新不能提前解除锁定。 | 模拟慢上传，主动刷新并再次提交，检查请求数和文件名。 |
| 07 | 任务、片段和分页总数由 PostgreSQL 同一快照读取，首开详情继续触发查看审计。 | 校验任务状态与片段响应，注入与旧详情不同的快照验证显示优先级。 |
| 08 | 新建与重试共用账号锁和 5 个活动任务的限制，重试不重复计入存储。 | 并发新建和两次重试抢最后一个名额，只接纳一条。 |
| 09 | 语音繁忙时释放租约，有界退避，取得新进度后重置等待次数。 | 第二段繁忙后修订第一段，再调度只识别第二段。 |
| 10 | 重试时清除失败段的复核标记，复核筛选只返回失败段和待复核的已识别段。 | 比较重试前后筛选结果和页头数量。 |
| 11 | 在适用范围内先消歧，识别按正确词去重限量，建议按当前页原文查询。 | 250 条词表中最早命中的词仍有建议，存在另一改法时取消建议。 |
| 12 | 共享和待审核词表提供稳定排序、分页总数、语言和词语筛选。 | 查找并撤销第 251 条，验证普通账号无权管理。 |
| 13 | 同一词条重复记忆和申请共享不增加容量，仅净增名额时检查上限。 | 满额时新词被拒，已有词可申请共享，正文与词条仍在同一事务内提交。 |
| 14 | 区分引擎热词输入和复核建议。默认本地引擎显示仅复核，支持热词的服务继续接收提示。 | 比较 local 与 gateway 能力及网关实际请求参数。 |
| 15 | WebVTT 按普通文字转义特殊字符，保留 TXT 与 SRT 各自的格式规则。 | 通过独立 Chromium 字幕轨读回导出结果，比较尖括号、实体字面值和箭头。 |
| 16 | 按批次和时间预算回收，跳过单个失败任务，记录积压。 | 105 条到期记录中一条模拟文件占用，其他任务正常回收，下一轮补清且有效租约保留。 |
| 17 | 离开转写时暂停播放器并移除音源。 | 浏览器回听中进入个人工作台，检查旧播放器已暂停且音源已释放。 |

## 验证入口

本轮 Node 专项和关联回归共 88 项通过，浏览器端到端 2 项通过。使用隔离 PostgreSQL 和临时目录串行执行。末页撤销测试用 261 条模拟共享记录，撤销唯一的第 14 页记录后退回第 13 页。数据库测试另用 251 条真实隔离记录验证分页、权限与撤销。

- `tests/transcription-reliability.test.js` 覆盖后端状态、容量、词表、混音、字幕与清理。
- `tests/transcription-workbench.test.js`、`tests/transcription-workbench-migration.test.js` 覆盖接口、抽轨、旧库数据和迁移回滚。
- `tests/transcription-ui-layout.test.js`、`tests/e2e/transcription.spec.js` 覆盖延迟响应、草稿、布局、上传、回听、下载和任务回跳。
- `tests/speech-provider.test.js`、`tests/e2e/speech-settings.spec.js` 覆盖语音能力和配置。

在项目根目录执行以下命令可复跑以上两组测试。

```powershell
$env:PIVOT_TEST_TMP_ROOT = 'E:\pivot\.tmp\node-tests'
node scripts/run_node_tests.js transcription-ui-layout.test.js transcription-workbench.test.js transcription-workbench-migration.test.js speech-embedded.test.js speech-provider.test.js speech-settings.test.js speech-settings-browser.test.js speech-runtime-paths.test.js speech-streaming.test.js app-availability.test.js app-availability-client.test.js user-work-items.test.js speech-browser-client.test.js transcription-reliability.test.js chat-workspace-template.test.js personal-workbench.test.js
node scripts/run_e2e_tests.js transcription.spec.js speech-settings.spec.js --workers=1
```

## 升级与边界

按[转写部署说明](../deployment/音视频转写部署与发布验收.md)升级全部服务实例。队列新增字段由启动迁移创建。旧稿和已修订段保留，已经混为静音的历史结果不会自动重跑，需重新提交原件。处理 8 声道两小时录音时，临时 PCM 可达约 1.72 GiB。

本机额外验证 12 种格式上传和解码、两小时静音 FLAC 的 600 段连续性和超时长拒绝。短样例使用本地 FunASR，格式和浏览器流程使用固定识别响应。尚需在目标环境验证长会议录音质量、方言、GPU、多实例和持续并发负载。
