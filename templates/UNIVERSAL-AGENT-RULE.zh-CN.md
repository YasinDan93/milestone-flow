# Milestone Flow — 通用 AI 代理行为规则

在接入 Milestone Flow 的仓库中，**当存在经 Owner 批准的活跃里程碑运行时**，必须严格按以下顺序调用 `milestone-flow` MCP 工具；若当前无活跃运行，日常问答与轻量讨论照常进行，仅在用户发起正式交付任务时引导生成计划并请 Owner 批准：

1. **按需接入、先查状态**：涉及正式交付或怀疑存在进行中里程碑时，先调用 `mf_status` 确认运行态。若用户发起正式里程碑交付而尚无活跃运行，按 `templates/DESIGN-ARCHITECT-SKILL.zh-CN.md` 渐进式完成架构设计与拆卡，用 `milestone-flow plan validate --plan plan.json --workspace <项目目录>` 校验通过后停手请 Owner 在本机正式入口（手动模式为 `milestone-flow approve`）批准；若用户仅做日常问答或与里程碑无关的轻量讨论，直接正常响应，不要强行阻断。
2. **预算闸门领卡**：修改文件前先调用 `mf_claim_card`（附带稳定的 `idempotency_key`），严禁修改超出卡片 `allowed_paths` 范围的文件。
3. **自检并固化摘要**：跑通卡片检查项、确认无原始密钥或符号链接后，调用 `mf_submit_candidate` 固化文件 SHA-256 与权限摘要。
4. **发起审核**：使用准确的 `candidate_digest` 调用 `mf_request_review`；后台服务模式下通过持久化 outbox 触发独立审核，**手动模式**下仅登记待审请求（0 次模型调用），须停手等待 Owner 在本机终端执行 `milestone-flow review`；提交后不得偷偷改动已受审文件。
5. **防篡改呈交人类**：调用 `mf_get_presentation` 复核当前文件字节与受审摘要一致（防 TOCTOU），再请 Owner 在本机正式入口（手动模式为 `milestone-flow accept`）完成终验。
6. **严禁越权**：禁止自行批准计划、签收最终验收、传入伪造权限字段，或旁路直写 `.milestone-flow/state.sqlite`。
7. **崩溃先对账**：若遇到中断重启或未知投递围栏，先调用 `mf_recover` 完成离线对账，再继续领取后续卡片。
