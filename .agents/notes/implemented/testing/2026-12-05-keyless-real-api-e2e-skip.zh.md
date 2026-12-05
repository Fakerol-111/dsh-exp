# Agent Note: 无密钥时真实 API e2e 运行改为跳过而非失败

Status: implemented

[English](2026-12-05-keyless-real-api-e2e-skip.md) | 中文

## 问题

[.github/workflows/e2e.yml](../../../../.github/workflows/e2e.yml) 在 `push`、`pull_request`、`workflow_dispatch` 以及每夜 `schedule` 上对外部 DeepSeek API 运行 `pnpm run test:e2e`。[最初的 real-API CI 决策](2026-06-19-real-api-e2e-ci.zh.md)把它的 preflight 定为无条件的存在性检查：没有 `DEEPSEEK_API_KEY_EXTERNAL` 就 `exit 1`。这条规则适合该工作流最初服务的仓库：那里 secret 存在，静默跳过会掩盖它的丢失。

它不适合一个继承了工作流却没有 secret 的检出。在这类检出里，每次定时运行都会在一分钟内因为一个无人配置的密钥而失败：一个永久红、不报告任何产品缺陷、让维护者习惯忽略该检查、且永远跑不到它宣称的套件的定时任务。配置 secret 并非总是可行；这个实验检出使用自己的 provider 密钥，没有可公开的外部 DeepSeek 密钥。

## 决策

preflight 决定这次运行能否测试任何东西，无密钥时跳过昂贵的步骤而不是失败：

- 未设置 `DEEPSEEK_API_KEY_EXTERNAL` 时向 `$GITHUB_OUTPUT` 写入 `skip=true`，输出一条点名该 secret 的 `::warning::` 注解，并以 0 退出。
- `Build (lib for the e2e example bins)`、`Prepare Office runtime` 和 `E2E tests (real DeepSeek API)` 各自带有 `if: steps.preflight.outputs.skip != 'true'`，因此无密钥的运行在构建之前、在消耗 API 调用之前就停下。
- secret 存在时写入 `skip=false`，其余不变：同样的构建、同样固定的 `DEEPSEEK_BASE_URL`、同样的套件。

[scripts/ci-workflow.spec.ts](../../../../scripts/ci-workflow.spec.ts) 锁定这个分工：preflight 不得包含 `exit 1`，其后的每个步骤必须恰好带有该守卫。

### 绿色运行意味着什么

无密钥的绿色运行只证明工作流定义可以解析、preflight 跑过了。它不说明产品如何，也不得被当作产品证据引用。注解就是该运行的状态说明；引用一个绿色 e2e 检查之前先读它。

## 曾考虑的替代方案

- **保留硬失败并要求配置 secret。** 对无密钥检出予以否决：定时任务会因一个配置事实永久变红，而这份红不携带产品信号。在仓库自身持有密钥的场景下原推理仍然成立，因为那里的静默跳过会把被删除或改名的 secret 变成不可见的虚假通过（[最初的决策](2026-06-19-real-api-e2e-ci.zh.md)）。
- **在 job 级跳过。** 不可行：GitHub 在 `jobs.<job_id>.if` 中不提供 `secrets` 上下文，存在性只能在步骤内部检测。把检查留在步骤里也让 job 上不可信 PR 的 `if:` 保持不变。
- **在本仓库停用该工作流。** 予以否决：文件会与已交付的设计脱节，`workflow_dispatch` 随之消失，也没有任何记录说明原因。
- **只守卫 `schedule` 触发器。** 予以否决：`push` 有同样的缺陷，没有 secret 的仓库同样会在每次推送到 `main` 时失败。

## 后果

无密钥检出得到一次约一分钟的绿色运行和一条警告注解；有密钥的检出不受影响。代价是：在确实持有 `DEEPSEEK_API_KEY_EXTERNAL` 的仓库里删除或改名它，现在会退化成同样的绿色空转而非失败检查——信号从检查结论转移到注解，只有读运行日志的人才能发现，因此定时覆盖可能悄悄停止。

该行为由工作流单测锁定，而不是由 CI 运行锁定，因为它所替代的状态（一个没有 secret 的仓库）在 job 内部不可观测。
