# 测试精简汇总

实现基线 `a399ec9`，日期 2026-12-27。合计由 4314 项减到 297 项，上限为 299 项。

逐文件去向、不再自动验证的行为和改坏实现的完整记录在三份明细中：

- [应用外壳、改动、历史、文件、工作台与集成](app.md)
- [其余前端](frontend.md)
- [桌面端与远端组件的 Rust](rust.md)

## 数量

| 部分 | 精简前 | 精简后 | 其中跳过或忽略 |
| --- | --- | --- | --- |
| 前端单元与组件 | 3277 | 184 | 0 |
| 前端集成 | 25 | 4 | 0 |
| Rust `twiglane` | 882 | 87 | 1 |
| Rust `twiglane-agent-v2` | 115 | 17 | 0 |
| 远端组件 v1（Python） | 15 | 5 | 0 |
| **合计** | **4314** | **297** | **1** |

- 精简后的数量来自 `node scripts/count-tests.mjs`，精简前的数量来自三份明细里的运行器报告。
- Rust 为 macOS 的数量。精简前 Linux 为 1004 项，Windows 为 950 项。精简后的 104 个测试标记都没有平台条件，三个平台数量相同，但 Linux 与 Windows 只按源码核对，待 CI 确认。
- v1 的 15 项此前没有任何命令、CI 或文档运行，也没有计入需求和三份明细的统计，不含它时精简前为 4299 项。v1 组件 `remote-agent/agent` 仍随发布签名，这些是它唯一的专门测试，所以合并后保留并计入总数。
- 唯一忽略的是真机用例 `real_v2_opens_native_and_cliora_task`，需要受控 SSH 主机和 Cliora 测试库，用 `scripts/remote-worktree/verify-desktop-parity.mjs` 手动运行。

不计入总数的检查，数量没有增加：

| 检查 | 精简前 | 精简后 |
| --- | --- | --- |
| 界面场景脚本 `scripts/ui-preview/check-scenarios.mjs` | 99 | 99 |
| 发布门禁 `.github/scripts/release-gate.test.cjs` | 7 | 7 |

两份脚本与基线逐字节相同。

## 数量检查

```sh
CARGO_TARGET_DIR=<已编译的目录> node scripts/count-tests.mjs
```

- 总数达到 300、缺少某一部分、某一部分为零，或有文件载入失败时，以非零状态退出。
- 跳过、`todo` 和忽略的用例都计入，`it.each` 按展开后计。`vitest list` 默认不展开 `it.each`，也不列出跳过的用例，所以脚本使用 Vitest 的 Node 接口。
- Rust 的工作区与成员从仓库里的 `Cargo.toml` 自动发现，拆包后不需要改脚本。不属于任何工作区的清单会报错。
- 远端组件 v1 用 unittest 收集，需要 Python 3，可用 `PYTHON` 指定程序。
- 确实没有测试的包（例如只提供夹具）要在自己的 `Cargo.toml` 里写 `[package.metadata.count-tests]` 的 `none = "原因"`，否则按零用例失败。
- 编译参数与 `cargo test --locked --workspace` 相同，已有产物会直接复用。

合并后的步骤数单独列出，**只供参考，不是用例数**：前端 910，集成 25，`twiglane` 652，`twiglane-agent-v2` 92，远端组件 v1 为 15。这是源码静态统计，部分表格无法展开，也包含其他平台的步骤。

在仓库外的副本里核对过脚本会失败的情况：加入展开与跳过的用例使总数到 300、成员包没有用例、缺少远端组件清单、测试文件载入失败、清单不属于已锁定的工作区。加入新成员包后，它的用例、忽略用例和文档测试都会自动计入。Python 部分核对过目录缺失、没有用例、载入失败与跳过的用例。

## 远端组件 v1

```sh
python3 tests/remote-agent/test_agent.py
```

CI 目前没有运行这条命令，由后续的 CI 任务接入。它依赖 POSIX，不能在 Windows 上运行。

15 项原用例全部成为步骤，70 行断言没有改动。每步重建临时仓库、状态目录与组件进程，失败时报告步骤名，其余步骤继续运行。组件 30 秒不回答时会被结束，步骤随之失败。

| 用例 | 步骤 |
| --- | --- |
| `test_receipts_are_durable_and_never_replayed` | `write_receipt_reconnect_and_external_changes`、`reflog_disabled_still_confirms_original_commit`、`agent_killed_after_ref_update_can_recover_without_reflog`、`precommit_hook_failure_leaves_original_index_and_head` |
| `test_concurrent_and_external_changes_stop_the_commit` | `concurrent_clients_only_one_can_use_original_generation`、`external_add_after_validation_is_not_committed`、`external_branch_switch_does_not_write_either_branch` |
| `test_index_writes_touch_only_the_selected_entry` | `file_replaced_by_directory_stages_only_selected_deletion`、`staged_deletion_with_recreated_file_can_be_reset_or_committed` |
| `test_worktrees_are_identified_exactly` | `unborn_linked_and_invalid_worktrees`、`worktree_paths_with_literal_newlines` |
| `test_diffs_match_the_selection_and_expire` | `snapshot_task_net_diff_and_literal_paths`、`baseline_compares_recreated_untracked_file_to_its_original_blob`、`new_selection_supersedes_diff_while_git_is_computing`、`paged_diff_invalidated_on_switch_or_external_change` |

在仓库外的副本里逐处改坏 `remote-agent/agent`，恢复后全部通过：

| 保护 | 改坏位置 | 失败的步骤 |
| --- | --- | --- |
| 回执重放 | 重发时忽略已有回执 | `write_receipt_reconnect_and_external_changes`、`reflog_disabled_still_confirms_original_commit`、`agent_killed_after_ref_update_can_recover_without_reflog` |
| 回执归属 | 不核对请求摘要 | `write_receipt_reconnect_and_external_changes` |
| 并发写入 | 不核对代次 | `concurrent_clients_only_one_can_use_original_generation`，以及两个外部改动步骤 |
| 外部改动 | 发布提交前不再复核状态 | `external_add_after_validation_is_not_committed`、`external_branch_switch_does_not_write_either_branch` |
| 崩溃恢复 | 不用 Git 引用证明补全回执 | `agent_killed_after_ref_update_can_recover_without_reflog`，以及其余三个提交步骤 |

## 关键场景

每类各列一项成功路径和一项失败或边界路径，不是全部保留用例。前端写文件名与步骤，Rust 写用例名与步骤。

| 场景 | 成功路径 | 失败或边界路径 |
| --- | --- | --- |
| 提交、推送、合并、变基与同步 | resolve“无冲突时一次完成：开始合并后直接用填写的说明提交”；`fetch_pull_and_publish_handle_divergence` 的 `fetch_does_not_touch_worktree_and_fast_forward_pull_refreshes` | sync“推送失败保留本地提交结果，重试只推送且不会再次提交”；`force_push_always_carries_a_matching_lease` 的 `force_push_with_lease_refuses_when_remote_moved_after_preview` |
| 不可逆操作的确认、范围与备份 | discard-backups“整次恢复不带路径，成功后应用快照、提示结果并刷新列表”；`clean_removes_only_selected_untracked_paths` | git-workflows-core“脏工作区选择 --hard 强制二次强确认并要求显式勾选；取消不写入，勾选确认才执行”；`discard_stops_when_a_safe_backup_is_impossible` 的 `discard_stops_before_mutation_if_manifest_cannot_be_saved` |
| 批量目标、勾选失效、部分失败与结果未知 | batch-sync“共享工作树仅获取一次，离线不影响其他仓库，待确认回执不作为可重试的失败”；stage-queue“超过单批上限的大批量全选自动分片提交，且相邻请求合并不会越过上限” | batch-sync“返回同范围恢复键盘勾选，目录失效后排除并提示”；remote-reconnect“回执仍未知时恢复连接但写入保持禁用” |
| 过期响应、写入串行、代次与草稿 | `repository_writes_are_serial_across_threads_and_processes` 的 `same_repo_writes_are_serial_and_other_repos_can_overlap`；stage-queue“同一文件先暂存再取消：按点击顺序执行，乐观值以最后一次点击为准；不同类请求不合并” | `stale_or_cancelled_work_never_starts_or_returns` 的 `stale_generation_does_not_start_work`；clean-untracked“勾选的文件本身有未保存草稿时拦截删除；只有同名前缀的草稿不拦截” |
| 凭据、路径、符号链接、参数注入与远端协议 | `http_sync_retries_once_with_a_scoped_credential` 的 `sync_over_http_asks_for_login_and_retries_with_one_shot_credential`；`agent_installation_accepts_only_verified_artifacts` 的 `selects_the_artifact_for_the_probed_target_only` | `git_arguments_cannot_be_injected` 的 `revision_input_rejects_options_and_whitespace`；`edit_refuses_links_metadata_and_foreign_roots` 的 `edit_snapshot_and_save_refuse_symlinks`；`handshake_and_frames_reject_unknown_input` 的 `every_op_rejects_execution_fields` |
| 命令名与参数一致 | api“写入类命令名与 camelCase 参数和 Rust 侧一致”；`commands_permissions_and_arguments_match` 的 `frontend_and_ipc_use_request_id_camel_case` | 同一 Rust 用例的 `command_registration_is_identical_in_handler_manifest_and_capabilities`（漏登记即失败）；remote-worktree-ui“白名单与 Rust 侧的 BRIDGE_READ_OPS / BRIDGE_WRITE_OPS 逐项一致” |

## 改坏实现的证据

| 场景 | 证据位置 |
| --- | --- |
| 提交、推送、合并、变基与同步 | app.md 的提交与暂存、强制推送；frontend.md 的合并、冲突、变基、强制推送；rust.md 的强制推送租约、变基说明 |
| 不可逆操作 | app.md 的放弃与删除确认；frontend.md 的重置、清理、储藏、分支与标签删除、放弃；rust.md 的放弃备份、重置、清理 |
| 批量、失效、部分失败与未知 | app.md 的批量目标与部分失败；frontend.md 的远端结果未知；rust.md 的远端结果未知、回执重放 |
| 过期响应、串行、代次与草稿 | app.md 的过期响应、草稿保护；frontend.md 的过期响应；rust.md 的写入串行、代次、过期补丁 |
| 凭据、路径、链接、注入与协议 | app.md 的密码框；frontend.md 的凭据；rust.md 的路径越界、符号链接、参数注入、凭据隐藏、帧大小、远端执行字段 |
| 命令名与参数一致 | app.md 的 IPC 参数；frontend.md 的远端命令清单；rust.md 的命令与权限、命令参数 |

六类都有证据。T4 新增或改动的步骤，以及由 Rust 兜底但此前没有改坏记录的两项，也在仓库外的副本中逐处验证，恢复后通过：

| 保护 | 改坏位置 | 失败的步骤 |
| --- | --- | --- |
| 清理前核对草稿 | `CleanModal.svelte` 去掉路径完全相同的比较 | clean-untracked“勾选的文件本身有未保存草稿时拦截删除；只有同名前缀的草稿不拦截” |
| 未送回的意见 | `review-actions.svelte.ts` 改用准备返回后的签名 | review-sources-close“等待准备送回期间新增或改过的意见仍算未送回，关闭前要确认” |
| 版本参数注入 | `git/history.rs` 不拒绝以 `-` 开头的版本 | `revision_input_rejects_options_and_whitespace` |
| 审查链接长度 | `cliora.rs` 去掉链接长度上限 | `rejects_oversized_input` |
| 中文 Git 提示 | `git/ops.rs` 不识别“不是 git 仓库” | `localized_probe_keeps_explicit_create_and_blocks_nested_init` |
| 二分查找 | `git/bisect.rs` 有改动时仍可开始 | `bisect_start_rejects_dirty_same_commit_reversed_range_and_stale` |
| askpass | `remote_ssh/password.rs` 不核对目标主机名；或同时去掉提示类型与主机密钥两层检查 | `answers_only_prompts_naming_the_bound_host` |

- 中文提示一项在同一用例里先有静态步骤失败，所以验证时停用了那个步骤，单独观察本步骤。修改前的写法没有设置 `LANGUAGE`，同样改坏时本步骤仍通过，说明当时没有覆盖中文提示。
- askpass 只去掉主机密钥这一层时用例仍通过，因为前一层只接受密码与口令提示，仍会拒绝。
- 审查链接原来的超长输入带有未知参数，去掉长度检查后仍会因此被拒绝。现在的输入只有长度超限，并先核对同类短链接可以接受。没有发现产品缺陷。

## 前端删除、由 Rust 兜底的行为

| 已删除的前端用例 | 兜底的 Rust 用例 | 步骤 |
| --- | --- | --- |
| 二分查找（bisect） | `bisect_converges_restores_and_rejects_unsafe_starts` | `bisect_converges_and_resets_to_original_branch`、`bisect_takes_over_external_session_and_supports_skip_and_blocks_discard`、`bisect_start_rejects_dirty_same_commit_reversed_range_and_stale`、`bisect_mark_handles_exit_code_2_when_only_skipped_commits_remain` |
| askpass（remote-ssh-native） | `ssh_authentication_uses_only_the_configured_method` | `answers_only_prompts_naming_the_bound_host`、`secret_file_is_private_and_removed_with_the_directory`、`password_auth_needs_a_saved_secret_and_then_uses_askpass_only`、`key_auth_never_falls_back_to_interactive_prompts` |
| 命令登记与权限（change-request-settings、remote-ssh-native） | `commands_permissions_and_arguments_match` | `command_registration_is_identical_in_handler_manifest_and_capabilities`、`capabilities_grant_only_explicit_terminal_ipc_not_a_generic_shell`、`change_request_commands_are_gated_and_use_camel_case_arguments` |
| 产物选择与安装（remote-ssh-native） | `agent_installation_accepts_only_verified_artifacts` | `selects_the_artifact_for_the_probed_target_only`、`missing_target_fails_before_any_bytes_are_read`、`windows_amd64_selects_an_executable_and_its_digest_signature`、`macos_gzip_resources_provide_the_original_signed_binary`、`tampered_or_unsigned_artifacts_are_rejected`、`missing_manifest_is_reported_not_guessed`、`install_streams_the_signed_artifact_and_replaces_atomically`、`a_mismatched_upload_never_replaces_the_existing_agent` |

没有兜底的部分：

- 二分查找的界面，包括按钮禁用原因、重置前的确认和横幅显示。Rust 只保证有改动时拒绝写入。
- askpass 与多数安装步骤只在 Unix 上运行。产物选择的步骤没有平台条件。

## 清理

- 删除 `tests/helpers/code.ts`，以及 `commands.ts` 的 `commandState`、`select-menu-helpers.ts` 的 `menuValues`。它们已没有引用。
- `tests/fixtures` 下的文件都仍被引用：`remote-host-sync` 由前端使用，`remote-parity`、`reviews`、`workspaces` 由 Rust 使用。内容没有修改。
- `vite.config.ts` 与 `vitest.integration.config.ts` 没有失去引用的内容，未修改。
- `scripts/check-contrast.mjs`、`src/styles/tokens.css`、`src/styles/review.css` 的注释和 `docs/integrations/remote-worktree.md` 不再提已删除的测试。没有自动检查的样式约束在注释里写明需要人工核对。
- `scripts/delivery-lib.d.mts`、`generate-fixture.d.mts`、`measure-delivery.d.mts` 原来供已删除的前端测试使用，现在没有 TypeScript 引用。它们不在本次范围内，尚未删除。

## 运行记录

本机 macOS（arm64，8 核），Node.js 26.13.0。Rust 全量结果沿用 [rust.md](rust.md) 的运行记录，本次只运行受影响的用例。

| 命令 | 结果 |
| --- | --- |
| `npm test -- --maxWorkers=3` | 184 通过，没有跳过 |
| `npm run test:integration` | 4 通过，没有跳过 |
| `npm run check` | 0 错误，0 警告 |
| `python3 tests/remote-agent/test_agent.py` | 5 通过，合并前的 15 项也全部通过 |
| `node scripts/count-tests.mjs` | 合计 297，通过 |
| `cargo test --lib`，筛选 `git_arguments_cannot_be_injected`、`cliora_links_and_receipts_are_validated`、`git::ops::tests` | 3 通过 |
| `cargo test`，远端组件的 `shared_parity_scenarios_drive_the_remote_agent` | 1 通过 |
| 桌面端 `cargo clippy --locked --all-targets -- -D warnings` | 通过 |
| `node --test .github/scripts/release-gate.test.cjs` | 7 通过 |
| `node scripts/check-contrast.mjs` | 通过 |

- `verify-desktop-parity.mjs` 加上 `--ignored` 后，用同名的替身测试程序核对：`parseGate` 能识别通过，不加参数时判为失败。没有连接真机。
- 已保存的两份 SSH 证据（`ssh-parity-development/debian-*.json`）记录的是旧命令。证据检查要求源码与记录时一致，它们在本次修改前已经不满足，需要新证据时重新运行。
