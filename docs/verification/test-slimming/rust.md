# Rust 测试精简记录

实现基线 `a399ec9`，日期 2026-12-27。范围是 `src-tauri/src` 与 `remote-agent/v2`。

## 数量

| 平台 | 精简前 | 精简后 | 其中桌面 | 其中远端组件 |
| --- | --- | --- | --- | --- |
| macOS | 997 | 104 | 87 | 17 |
| Linux | 1004 | 104 | 87 | 17 |
| Windows | 950 | 104 | 87 | 17 |

- 上限为单一平台 105 项。macOS 的前后数量来自 `cargo test`。Linux 与 Windows 的数量按 cfg 统计：104 个测试标记都没有平台条件，平台差异只出现在步骤上。
- 计数包含 1 个忽略用例 `real_v2_opens_native_and_cliora_task`。它需要受控 SSH 主机、Cliora 测试库和 `TWIGLANE_T4_*` 环境变量。原来缺少变量时直接返回并显示通过，现在明确忽略，手动运行缺少变量时会失败。
- 源码中原有 1026 个测试标记，746 个保留（其中 4 个仍是独立用例，其余作为步骤），280 个删除。

## 合并方式

- 同一场景的原用例成为一个用例里的步骤，断言原样移入。唯一改动的断言是无效帧用例，增加了 30 秒时限。
- 步骤由 `test_support.rs` 的 `steps!` 执行，远端协议测试有同样的本地版本。每步在独立线程运行，异步步骤使用独立运行时，夹具由步骤自建。失败时输出“失败步骤：名称”。
- 每步上限 180 秒，超时按失败报告步骤名。等待子进程、管道、通道或网络的步骤因此不会挂住整个任务。已在临时副本把上限改为 1 毫秒，确认会报告超时。
- 在分组清单基础上再合并：标签、工作区、同步票据、IPC 与权限、启动参数与退出确认、Windows 子进程、Windows 与 Linux 的写入和回收站、SSH 认证。
- 清单之外补回 18 个步骤：组件产物选择 4 个，Cliora 非法链接 5 个，任务审查范围 2 个，变基编辑器 2 个，逐行追溯、备份超预算、活动日志脱敏、远端差异分页、远端终端旧快照各 1 个。
- 审查后又补回 163 个原用例作为步骤，用例数不变。首次记录用“由保留步骤覆盖”解释了部分删除，复核发现并不成立，涉及 SSH 信任、凭据目标、克隆互斥、状态令牌、提交模板越界、标签签名判定、变基说明、远端写入回执等。补回的断言与基线相同。

## 改坏实现的验证

在仓库外的临时副本中改坏，恢复后同一批用例全部通过。

| 保护 | 改坏位置 | 失败用例 | 失败步骤 |
| --- | --- | --- | --- |
| 写入串行（跨进程） | `git/gate.rs` 锁文件不再独占创建 | `repository_writes_are_serial_across_threads_and_processes` | `repo_write_lock_excludes_a_second_owner_and_releases_on_drop` |
| 写入串行（进程内） | `git/schedule.rs` 写入不取同一把锁 | 同上 | `same_repo_writes_are_serial_and_other_repos_can_overlap` |
| 代次 | `git/schedule.rs` 过期代次仍启动 Git | `stale_or_cancelled_work_never_starts_or_returns` | `stale_generation_does_not_start_work` |
| 过期补丁 | `git/changes.rs` 不核对补丁快照 | `unsafe_or_stale_patches_are_rejected_without_writing` | `stale_patch_is_rejected_and_refreshed_without_writing` |
| 强制推送租约 | `git/command.rs` 租约换成 `--force` | `force_push_always_carries_a_matching_lease`、`git_arguments_cannot_be_injected` | `force_push_with_lease_previews_both_sides_and_overwrites_after_confirmation`、`force_push_command_only_carries_a_lease_with_an_expected_value` |
| 放弃备份 | `git/discard_backup.rs` 清单写失败仍继续 | `discard_stops_when_a_safe_backup_is_impossible` | `discard_stops_before_mutation_if_manifest_cannot_be_saved` |
| 重置 | `git/resolve.rs` 有改动时不要求二次确认 | `reset_and_reflog_restore_are_guarded` | `reset_preview_and_branch_enforce_soft_mixed_hard_and_guards` |
| 清理 | `git/clean.rs` 忽略选中范围 | `clean_removes_only_selected_untracked_paths` | `clean_untracked_removes_only_selected_paths_and_protects_nested_tracked_and_stale` |
| 路径越界 | `git/files.rs` 不拒绝 `.git` 与上级目录 | `review_tokens_follow_content_and_reject_unsafe_paths`、`entry_create_copy_and_move_stay_bound_to_opened_parents`、`permanent_delete_reports_partial_failure` | 三个用例各自的路径拒绝步骤 |
| 符号链接（编辑） | `git/files.rs` 编辑不识别链接 | `edit_refuses_links_metadata_and_foreign_roots` | `edit_snapshot_and_save_refuse_symlinks` |
| 符号链接（读取） | `git/files.rs` 同时去掉末级检查与逐级检查 | `directory_and_search_reads_stay_inside_the_repository` | `symlinks_are_visible_but_never_followed` |
| 参数注入 | `git/stream.rs` 版本名允许以 `-` 开头 | `git_arguments_cannot_be_injected` | `revisions_reject_options_and_ranges` |
| 凭据隐藏 | `redact.rs` 不隐藏地址中的用户信息 | `secrets_are_redacted_without_hiding_ordinary_text`、`credentials_are_scoped_and_never_recorded` | `redacts_url_userinfo_tokens_and_keys`、`enforces_ring_buffer_cap_repo_isolation_and_redaction` |
| 凭据范围 | `git/credential.rs` 请求头不限定来源 | `credentials_are_scoped_and_never_recorded` | `sync_env_needs_a_target_and_scopes_to_it` |
| 设置与草稿 | `state.rs` 损坏文件允许被覆盖 | `settings_survive_corruption_and_migration` | `corrupt_file_is_not_overwritten_and_temp_is_ignored` |
| 远端结果未知 | `remote_worktree.rs` 有待确认写入时仍发送 | `pending_remote_writes_are_confirmed_by_receipts` | `a_pending_write_blocks_a_second_provider_without_sending_another_write` |
| 桥接字段 | `remote_worktree.rs` 放行程序与环境变量字段 | `bridge_only_forwards_supported_operations` | `bridged_fields_never_carry_programs_shells_directories_or_environment` |
| 帧大小 | `remote_worktree_transport.rs` 不限制应答大小 | `transport_frames_are_validated_and_bounded` | `malformed_or_oversized_frames_close_the_connection` |
| 组件摘要 | `remote_ssh/artifact.rs` 摘要不符仍接受 | `agent_installation_accepts_only_verified_artifacts` | `tampered_or_unsigned_artifacts_are_rejected` |
| 确认票据 | `remote_ssh_sync.rs` 读取密码不消耗票据 | `host_sync_tickets_are_single_use_and_confirmed` | `password_scope_without_a_ticket_returns_confirmation_required_and_no_secret` |
| 命令与权限 | `capabilities/default.json` 漏掉一个命令 | `commands_permissions_and_arguments_match` | `capabilities_grant_only_explicit_terminal_ipc_not_a_generic_shell` |
| 命令参数 | `src/lib/api.ts` 的 `requestId` 改名 | 同上 | `frontend_and_ipc_use_request_id_camel_case` |
| 远端执行字段 | 远端 `server.rs` 接受程序与 shell 字段 | `handshake_and_frames_reject_unknown_input` | `every_op_rejects_execution_fields` |
| 远端未声明字段 | 远端 `server.rs` 删除工作区不核对字段 | 同上 | `worktree_remove_rejects_fields_it_does_not_understand` |
| 回执摘要 | 远端 `server.rs` 不核对请求摘要 | `receipts_are_never_replayed` | `a_registered_receipt_left_by_a_crash_is_never_replayed` |
| 回执重放 | 远端 `server.rs` 未确认的写入可重做 | 同上 | 同上 |
| 远端状态令牌 | 远端 `server.rs` 令牌过期仍写入 | `commits_leave_receipts_and_stale_tokens_write_nothing` | `stale_state_token_is_rejected_without_writing_the_index` |
| SSH 信任 | `remote_ssh/config.rs` 配置修订不计入 known_hosts 内容 | `ssh_authentication_uses_only_the_configured_method` | `trust_file_edits_change_the_peer_revision_but_renaming_does_not` |
| 凭据目标 | `remote_worktree_transport.rs` 不过滤非 HTTP 认证目标 | `transport_frames_are_validated_and_bounded` | `auth_error_keeps_only_a_valid_http_auth_target` |
| 克隆互斥 | `remote_worktree.rs` 的 `ActiveClone` 可重复取得 | `clone_and_push_recovery_never_repeat_the_write` | `clone_check_has_one_consumer_per_account_and_fingerprint` |
| 远端旧状态 | `remote_worktree.rs` 接受较旧的状态应答 | `pending_remote_writes_are_confirmed_by_receipts` | `equivalent_status_replies_do_not_interrupt_a_receipt_check` |
| 状态令牌 | `git/ops.rs` 令牌不计入暂存区 | `unsafe_or_stale_patches_are_rejected_without_writing` | `state_token_tracks_head_index_and_worktree_content` |
| 行选择 | `git/patch.rs` 接受重复选择的行 | 同上 | `line_patch_rejects_unselectable_missing_and_duplicate_picks` |
| 提交模板越界 | `git/config.rs` 允许模板路径含 `..` | `git_config_and_identity_reject_secrets_and_invalid_values` | `reads_commit_template_with_missing_and_size_limit_guards` |
| 任务互斥 | `git/stream.rs` 同名任务可重复登记 | `stale_or_cancelled_work_never_starts_or_returns` | `job_registry_cancels_and_unregisters` |
| 写锁通道 | `git/schedule.rs` 回收使用中的仓库通道 | `repository_writes_are_serial_across_threads_and_processes` | `prunes_idle_lanes_above_threshold_without_evicting_active_or_writing_lanes` |
| 忽略规则 | `git/workspace.rs` 允许 `..` | `ignore_files_stay_inside_the_repository_and_detect_conflicts` | `ignore_rules_are_single_line_and_not_negations` |
| 批量请求注入 | `git/sizes.rs` 对象名允许换行 | `git_arguments_cannot_be_injected` | `batch_omits_duplicate_and_unusable_names_without_shifting_results` |
| 凭据来源 | `git/credential.rs` 来源允许带用户信息 | `credentials_are_scoped_and_never_recorded` | `origin_is_scheme_and_host_only` |
| 子模块冲突 | `git/submodule.rs` 不标记冲突 | `submodule_updates_protect_dirty_and_unknown_targets` | `unmerged_gitlinks_are_conflicts_even_when_status_says_checked_out` |
| 标签租约 | `git/tags.rs` 期望值误用提交而非标签对象 | `force_push_always_carries_a_matching_lease`、`tag_changes_require_the_expected_object` | `remote_tags_use_the_peeled_commit_of_annotated_tags`、`tag_push_force_overwrites_only_with_a_matching_lease` |
| 标签签名 | `git/tag_ops.rs` 被篡改的签名报为无法确认 | `tag_changes_require_the_expected_object` | `classify_ssh_and_tool_samples` |
| 推送记录 | `git/resolve.rs` 无法解析的记录当作未推送 | `undo_commit_refuses_published_or_unsafe_history` | `publication_parsers_keep_unreadable_records_closed` |
| 变基说明 | `git/rebase_editor.rs` 压缩时丢掉被压缩提交的说明 | `interactive_rebase_follows_the_confirmed_plan` | `build_plan_groups_squash_and_converts_messaged_picks_to_reword` |
| 备份路径 | `git/discard_backup.rs` 不转义反斜杠 | `discard_touches_only_its_target_and_can_be_restored` | `quote_path_escapes_quotes_and_backslashes` |
| 文档快照 | `git/document.rs` 两处暂存区快照核对都失效 | `documents_are_versioned_and_reject_untrusted_sources` | `document_index_snapshot_rejects_changed_related_resource` |
| 组件探测 | `remote_ssh/transport.rs` 接受非法摘要 | `agent_installation_accepts_only_verified_artifacts` | `parses_probe_fields_and_host_keys` |
| 同步新主机 | `remote_ssh_sync.rs` 新主机默认启用 | `host_sync_writes_detect_conflicts_and_report_receipts` | `first_time_association_creates_one_disabled_record_with_the_shared_id` |
| 主机删除 | `state.rs` 删除主机时关闭总开关 | `drafts_and_hosts_persist_without_secrets` | `deleting_a_target_keeps_other_hosts_and_the_switch` |
| 审查来源 | `remote_worktree/review.rs` 比较时忽略目标修订 | `remote_review_sources_and_returns_are_bound` | `a_new_host_sync_reference_is_not_a_source_change` |
| 审查来源恢复 | `cliora.rs` 恢复窗口时不作废待处理来源 | `cliora_links_and_receipts_are_validated` | `webview_restore_expires_only_unaccepted_opens_and_keeps_capacity_visible` |
| 变更请求目标 | `change_request.rs` 多个远程时不要求选择 | `tokens_never_reach_untrusted_or_changed_targets` | `ambiguous_remotes_return_choices_before_any_platform_request` |
| 监听丢事件 | `watch.rs` 忽略重新扫描事件 | `watcher_reports_repository_changes_and_ignores_noise` | `rescan_events_always_refresh` |
| 终端上限 | `terminal.rs` 不限制会话数 | `terminal_sessions_stream_replay_and_exit` | `session_count_per_repository_is_capped` |
| 远端取消 | 远端 `server.rs` 已结束的请求也报已取消 | `concurrent_requests_and_cancellation_stay_separate` | `cancel_reports_unknown_targets_and_leaves_the_repository_usable` |
| 远端按块暂存 | 远端 `server.rs` 暂存方向取反 | `irreversible_remote_writes_leave_receipts` | `patch_stages_only_the_selected_hunk_and_unstage_restores_the_index` |
| 远端忽略规则 | 远端 `server.rs` 写入目标取反 | `receipts_are_never_replayed` | `ignore_rules_write_to_the_selected_repository_target_and_replay_once` |

几点说明：

- 读取路径的符号链接有多层检查。只去掉逐级检查，或再去掉目录的规范路径核对，用例仍通过，因为其余层仍会拒绝。同时去掉末级与逐级检查后用例失败。
- 去掉帧大小限制时，原用例会无限等待，不会报错。第一次验证因此停住，进程由外部结束，不计为发现改坏。加上时限后重做，用例在 49 秒内（含编译）以断言失败结束。
- 文档快照有两层核对。只去掉第二层时用例仍通过，因为第一层会拒绝，两层都去掉后失败。
- 补回的步骤按类别抽查，没有逐个改坏实现。
- 远端把二分查找的“确认丢弃改动”固定为真时，运行的两个远端用例没有失败。这项确认只由桌面端用例验证共享实现，远端的字段传递没有验证。

## 发现的产品缺陷

- **本地化 Git 输出会造成误判，已修复**　系统语言为中文且没有设置 `LANG` 时，Git 输出中文，按英文文本识别的错误分类失效，例如删除有改动的工作区被标为写入未确认。基线代码中有 5 个原用例因此失败。提交 `3c98a66` 单独修复，默认设置 `LANGUAGE=en`，并在 `git/runner.rs` 增加一个步骤。验证命令不再需要 `LC_ALL=C`。

## 不再自动验证的行为

下表列出保留步骤没有直接验证的全部删除用例，括号内是它在基线 `a399ec9` 对应文件中的行号。`src-tauri/src` 下的文件省略前缀。有其他用例覆盖的 4 项和从未编译的 2 项写在“逐文件去向”中。

| 基线文件 | 不再验证的行为 | 原用例 |
| --- | --- | --- |
| `remote-agent/v2/tests/protocol.rs` | 远端组件自身的转发与应答：项目发现、差异与历史翻页、标签区间与校验、更新日志分段、文件树与预览、逐行追溯、后台获取时间、公共目录末尾空格与长路径。共享的 Git 实现由桌面用例验证，协议往返不再验证 | `project_discovery_finds_real_worktrees_and_reuses_member_identity`（334）、`open_returns_the_full_snapshot_and_diff_pages_by_cursor`（721）、`opens_a_worktree_whose_common_git_directory_ends_in_a_space`（1962）、`task_diff_cursors_round_trip_with_a_long_path`（1989）、`history_search_file_history_and_commit_diff_page_the_selected_range`（2024）、`pull_config_hint_reads_pull_rebase_without_changing_it`（2657）、`background_fetch_reports_the_remote_check_time`（2739）、`the_window_read_entries_track_branches_tags_and_commit_membership`（3915）、`file_tree_content_and_search_reuse_the_local_dtos`（4682）、`previews_and_markdown_sources_reuse_the_local_dtos`（4778）、`a_large_file_preview_requires_the_file_reply_budget`（4871）、`repository_reads_do_not_invalidate_the_event_cursor`（5286）、`blame_context_and_stash_preview_are_read_only_agent_capabilities`（5872）、`remote_agent_supports_r5_history_r6_tags_worktree_r7_patch_r8_config_and_r12_activity`（6506）、`tag_range_reads_the_commits_between_tags_and_lists_kind_metadata`（7259）、`tag_verify_classifies_unsigned_missing_and_ssh_signed_tags`（7676）、`changelog_chunks_are_contiguous_across_three_chunks_and_report_their_cost`（7862）、`changelog_chunk_cost_grows_with_the_cursor_at_scale`（7928）、`changelog_chunks_stay_exact_when_the_agent_spool_is_reused_rebuilt_or_keyed_apart`（8017）、`compare_files_page_pages_the_range_with_page_scoped_stats`（8129）、`single_repo_ux_capabilities_and_diff_options_patch_sync`（8422）、`stash_count_single_file_restore_and_export_patch_protocol`（8601） |
| `change_request/tests/create_cases.rs` | 自托管 GitLab 的端口与路径前缀，实例复用，默认草稿的提交列表，各平台列表路由探测携带认证 | `manual_gitlab_uses_web_port_and_prefix_for_an_ssh_remote`（187）、`route_probe_asks_each_provider_list_route_with_the_same_auth`（583）、`remembered_gitlab_instance_is_reused_by_remote_host`（808）、`draft_lists_commits_between_remote_tracking_refs`（842） |
| `change_request/tests/local_cases.rs` | 远程地址的合法写法解析，公有云地址，自托管地址去前缀 | `remote_location_parsing_covers_http_ssh_and_scp_like`（17）、`public_cloud_hosts_use_official_api_and_web_without_network`（68）、`manual_gitlab_strips_a_same_origin_web_clone_prefix_and_accepts_http_or_https_only`（255） |
| `change_request/tests/prepare_cases.rs` | 按上游选择远程与源分支 | `upstream_selects_remote_and_source_branch`（137） |
| `cli.rs` | 无参数启动，相对路径解析，待处理启动请求只取一次 | `no_args_and_macos_psn_return_none`（235）、`resolves_dot_relative_parent_and_absolute_paths`（303）、`pending_slot_takes_once_and_serializes_in_camel_case`（406） |
| `cliora.rs` | 合法链接的编码、基线与末尾斜杠，事件构造与附加信息，工作区状态换算，接受时间 | `accepts_spaces_unicode_and_baseline`（946）、`baseline_is_optional`（955）、`accepts_only_a_single_trailing_slash_after_the_host`（991）、`decodes_percent_escapes_only`（1074）、`builds_events_that_satisfy_the_inbound_rules`（1082）、`returned_carries_bounded_meta_without_changing_the_core`（1110）、`worktree_state_comes_only_from_a_real_read`（1266）、`accepted_at_is_recorded_on_accept_only_and_stays_out_of_protocol_urls`（1420） |
| `external_tools.rs` | 工具探测，旧配置迁移，参数展开，启动选择顺序，Windows 脚本垫片，真机 IDE 启动 | `snap_current_paths_survive_revision_refresh`（1237）、`detect_external_tools_is_read_only_and_returns_valid_executables`（1307）、`jetbrains_editor_column_args_upgrade_only_when_untouched`（1528）、`legacy_slots_migrate_to_tools_and_defaults`（1567）、`validation_saves_new_structure_and_checks_default_kinds`（1635）、`launch_tool_resolution_prefers_tool_id_then_repo_then_global`（1718）、`expands_dir_and_trims_file_arguments_for_new_presets`（1783）、`launch_dir_resolves_file_parent_directory_and_missing_paths`（1849）、`detection_skips_fallback_presets_and_requires_markers`（1864）、`path_cmd_shim_resolves_real_executable_without_running_it`（1912）、`launches_selected_tool_and_terminal_in_dir`（1941）、`real_host_jetbrains_detect_and_launch`（2079） |
| `external_tools/jetbrains.rs` | 各平台 IDE 目录探测、去重与版本排序 | `android_studio_version_comes_from_data_directory_name`（959）、`windows_tree_detects_products_versions_and_both_exe_names`（993）、`windows_prefers_64_bit_launcher_and_dedupes_path_hits`（1071）、`parse_script_paths_only_extracts_quoted_absolute_paths`（1154）、`macos_tree_detects_app_bundles_and_community_edition`（1167）、`linux_tree_detects_toolbox_opt_scripts_and_snap`（1216）、`windows_registry_paths_find_custom_install_dirs`（1379）、`launcher_dir_reports_every_product_it_contains`（1413）、`linux_path_skips_toolbox_scripts_and_launchers_without_product_info`（1433）、`build_numbers_sort_numerically_descending`（1475）、`preset_product_names_resolve_for_all_kinds`（1500） |
| `external_tools/jetbrains/registry.rs` | Windows 注册表中的安装目录读取，含对相对路径和环境变量值的拒绝 | `collects_jetbrains_android_and_uninstall_entries`（304）、`normalize_rejects_relative_env_and_control_values`（361）、`bin_dirs_from_install_dirs_and_launchers`（374） |
| `external_tools/presets.rs` | 预设清单的名称与参数 | `presets_drop_neovim_and_terminals_use_dir_placeholder`（658）、`retired_and_jetbrains_presets_keep_friendly_names`（687）、`shim_candidates_walk_up_from_bin_without_running_scripts`（699） |
| `git/activity.rs` | 打开仓库后活动日志有记录、可清空 | `backend_operations_record_and_clear_activity_for_repository`（388） |
| `git/activity.rs` | 活动日志保留的仓库数上限与淘汰顺序 | `enforces_lru_repo_cap_and_supports_prune_repo`（428） |
| `git/blame.rs` | 逐行追溯输出的解析：分组、改名来源、行内容 | `porcelain_groups_consecutive_lines_and_reuses_commit_metadata`（339）、`porcelain_with_text_keeps_line_contents_in_final_order`（364） |
| `git/changelog.rs` | 更新日志的分类、导出、分段一致、暂存清理，以及十万提交规模 | `classifies_like_the_frontend`（1352）、`formats_utc_timestamps`（1379）、`parses_log_records_with_separators_trimmed`（1386）、`exports_time_ordered_and_grouped_files_with_progress`（1412）、`chunked_remote_export_matches_local_export`（1617）、`spool_is_bounded_by_entries_bytes_and_age`（1745）、`chunk_spool_hits_falls_back_and_cleans_up`（1841）、`streaming_range_exceeds_buffered_limits`（2015）、`large_range_streams_with_bounded_memory`（2276） |
| `git/changes.rs` | 含 NUL 的源码按文本查看，且不能拼补丁 | `untracked_source_with_nul_can_be_read_as_text`（2410） |
| `git/changes.rs` | 二进制改动显示大小 | `binary_changes_report_sizes_instead_of_line_counts`（2437） |
| `git/changes.rs` | 改名、二进制、暂存后再编辑在状态中分开显示 | `external_index_rename_binary_and_edit_after_stage_are_distinct`（2476） |
| `git/changes.rs` | 展开上下文行的内容，以及过期、二进制时的拒绝 | `diff_context_lines_reads_worktree_and_index_slices_and_rejects_stale_or_binary`（3606） |
| `git/command.rs` | 分支列表命令的参数 | `branch_list_reads_origin_head_without_a_shell`（3589） |
| `git/config.rs` | 签名密钥是路径还是标识的判断，各路径类配置的缺失检查 | `signing_key_path_detection_and_path_existence_check`（1745） |
| `git/document.rs` | 含 `./` 的路径读到同一版本 | `document_curdir_spelling_reads_the_same_version_on_all_three_sides`（1320） |
| `git/document.rs` | Markdown 扩展名识别 | `document_markdown_detection_covers_only_markdown_extensions`（1593） |
| `git/document.rs` | 文档大小上限、编码类型、分页，以及翻页期间工作区文档变化时的拒绝 | `document_limits_types_pages_and_expected_version_are_truthful`（1604） |
| `git/document.rs` | 超大文档的分页读取与长行截断 | `document_source_streams_beyond_preview_limit_and_bounds_long_lines`（1710） |
| `git/document.rs` | 改名、删除、历史提交差异两侧的文档来源 | `document_rename_and_deleted_diff_sides_match_real_versions`（1856）、`document_history_sides_pin_the_parent_and_rename_source`（1920） |
| `git/document.rs` | 读取文档源码写入活动日志 | `source_page_records_cat_file_in_activity_log`（2265） |
| `git/files.rs` | 目录与搜索的排序、忽略规则、截断和翻页，索引与内容缓存按代次失效，文本类型识别，长行读取中取消，不可读目录提示 | `repeated_directory_enumeration_has_an_independent_cursor_and_keeps_bound_identity`（4686）、`natural_sort_preserves_numeric_case_and_unicode_order`（5748）、`path_search_top_results_match_full_sort_for_broad_queries`（5775）、`content_match_keeps_only_snippet_capacity_and_character_columns`（5843）、`cached_pages_preserve_byte_boundaries_and_invalidate_changed_files`（5859）、`cached_pages_keep_long_line_positions_and_cancellation`（5897）、`directory_versions_follow_only_the_file_metadata`（5968）、`wide_directory_batches_ignore_checks_within_the_git_output_limit`（5993）、`directory_is_direct_sorted_and_honours_ignore_switch`（6014）、`directory_sorts_names_naturally`（6068）、`deep_ignored_entries_stay_hidden_until_their_parent_is_expanded`（6092）、`tracked_paths_in_deep_ignored_directories_stay_visible`（6178）、`tracked_paths_are_never_hidden_by_ignore_rules`（6269）、`tracked_index_cache_is_scoped_to_repository_generation`（6339）、`tracked_index_membership_and_bounds_are_explicit`（6372）、`tracked_index_keeps_every_ancestor_prefix_and_counts_real_entries`（6390）、`tracked_index_cache_is_keyed_by_root_and_generation`（6418）、`path_list_truncation_is_a_partial_result_not_a_hard_failure`（6444）、`tracked_index_truncation_degrades_instead_of_failing`（6472）、`cancel_is_observed_while_consuming_a_long_line`（6541）、`cancelled_long_line_read_is_neither_success_nor_binary`（6557）、`text_pages_resources_and_invalid_types_are_distinct`（6572）、`svg_source_pages_as_text_and_search_hits_open_their_line`（6641）、`long_lines_and_page_budget_stay_bounded`（6788）、`truncated_text_preserves_utf8_validation`（6842）、`binary_content_after_the_probe_is_not_text`（6874）、`unreadable_directory_is_a_local_error`（6918）、`path_search_returns_tracked_untracked_and_derived_directories`（7017）、`path_search_ignored_switch_merges_ignored_paths_and_dedupes`（7062）、`path_search_is_bounded_and_orders_stably`（7115）、`content_search_reports_line_column_and_special_characters`（7186）、`content_search_scopes_directory_and_changed_only`（7270）、`content_search_honours_ignore_switch_for_the_current_request`（7349）、`content_search_marks_binary_invalid_utf8_and_unsupported_files`（7393）、`content_search_truncates_at_limit_instead_of_claiming_no_match`（7445）、`content_search_limit_is_exact_when_the_scope_is_exhausted`（7494）、`content_search_reads_svg_source_but_still_skips_real_resources`（7545）、`content_search_single_file_covers_lines_beyond_the_loaded_page`（7599）、`content_search_rejects_an_empty_query_while_path_search_lists_paths`（7756）、`content_search_stops_between_files_when_the_read_is_cancelled`（7878）、`edit_snapshot_reads_complete_text_with_digest_bom_and_line_endings`（8113） |
| `git/gate.rs` | 远端检查结果的保鲜时长边界 | `fresh_window_expires_without_marking_the_same_instant_stale`（215） |
| `git/heads.rs` | 直接读取 HEAD 得到分支、游离提交、附属工作区与缺失目录 | `reads_branch_detached_worktree_and_missing`（827） |
| `git/heads.rs` | 路径键区分大小写与反斜杠 | `overview_keys_preserve_case_and_literal_posix_backslashes`（928） |
| `git/heads.rs` | 工作区列表输出的解析 | `parses_worktree_list_records`（934） |
| `git/heads.rs` | 重复路径去重，主仓库只枚举一次并计入预算 | `reports_each_entry_when_the_batch_shares_one_recent_path`（1101）、`enumerates_each_main_once_and_counts_it_into_the_budget`（1206） |
| `git/heads.rs` | 已删除目录的工作区仍显示锁定原因与所属主仓库 | `preserves_authoritative_missing_worktree_metadata_when_listed_before_main`（1244） |
| `git/heads.rs` | 标签页状态轮询只读给定路径，不枚举工作区、不联网 | `tab_status_poll_probes_only_given_paths_without_worktree_enumeration`（1316） |
| `git/history.rs` | 历史筛选、签名状态、未推送与传入范围、行历史、任意版本对比、暂存详情、图片差异，以及目录缓存按仓库和代次隔离 | `commit_details_share_metadata_reads_and_keep_file_directories`（6076）、`file_directory_cache_is_scoped_to_commit_parent_repo_and_generation`（6274）、`commit_detail_reports_valid_invalid_unverifiable_and_unsigned_signatures`（6362）、`signature_codes_map_to_four_states`（6445）、`unpushed_scope_follows_upstream_and_falls_back_to_remotes`（6461）、`incoming_scope_lists_upstream_only_commits_and_is_empty_without_upstream`（6537）、`commit_diff_reads_full_file_and_binary_text_on_request`（6583）、`parsers_cover_parents_renames_and_stash_scope`（6630）、`containing_branches_and_range_diffs_answer_where_a_commit_lives`（6670）、`range_scope_lists_only_commits_after_the_baseline`（6728）、`detail_shows_root_merge_and_deleted_files_without_changing_the_worktree`（6891）、`file_history_page_includes_side_line_commits_beyond_the_first_page`（7289）、`dated_history_filters_author_time_inside_bounded_log_pages`（7376）、`empty_repository_is_not_reported_as_a_search_miss`（7442）、`stash_detail_and_file_diff_cover_tracked_and_untracked_files`（7848）、`pickaxe_grep_regex_case_sensitive_and_topology_filters`（8056）、`line_history_tracks_range_and_classifies_errors`（8271）、`resolve_revision_and_compare_validate_base_and_as_text`（8377）、`compare_file_diff_with_options_attaches_image_preview_sources_for_modify_add_delete`（8482）、`fallback_diff_lines_matches_standard_diff_line_kinds`（8694）、`stash_list_parses_parent_oid_for_history_badges`（9175）、`commit_worktree_file_diff_handles_modified_identical_and_missing_sides`（9423） |
| `git/identity_profile.rs` | 身份配置的空白清理与空值归一 | `validates_and_normalizes_profiles`（259） |
| `git/identity_profile.rs` | 未填写的签名字段不写入配置 | `profile_values_only_include_set_signing_fields`（348） |
| `git/ignore_rules.rs` | 被忽略的已跟踪文件列表的截断与计数 | `collector_keeps_limit_and_counts_rest_across_chunks`（611） |
| `git/locate.rs` | Git 版本号解析与最低版本判断 | `version_parser_marks_baseline`（294） |
| `git/ops.rs` | 未跟踪文件行数统计的预算 | `untracked_stats_are_exact_within_budget_and_unknown_beyond_it`（1261） |
| `git/ops.rs` | 从子目录打开仓库，同名仓库分开记录，缩写长度跟随配置 | `opens_real_repository_and_keeps_same_names_distinct`（1361） |
| `git/ops.rs` | 提交缩写长度的解析 | `abbrev_length_accepts_only_hex_abbreviations_in_git_range`（1437） |
| `git/ops.rs` | 打开仓库时显示领先与落后数 | `recorded_divergence_uses_non_negative_counts`（1750） |
| `git/ops.rs` | 设置接口返回的变更请求开关字段名 | `settings_report_change_requests_switch_off_by_default`（1802） |
| `git/parse.rs` | 状态输出的直接解析，含损坏输入的拒绝。正常流程由真实 Git 用例间接经过 | `summary_counts_match_full_status_for_all_record_kinds`（298）、`summary_rejects_the_same_malformed_input_as_full_status`（320）、`parses_nul_status_with_spaces_and_renames`（336）、`parses_submodule_field_and_gitlink_mode`（358）、`branch_ab_signs_are_directions`（378）、`parses_unborn_and_detached_headers`（391）、`classifies_binary_without_treating_it_as_text`（401） |
| `git/patch.rs` | 补丁拼接的逐项细节、换行与字节边界、行数统计。按块和按行写入由 `git/changes.rs` 的真实 Git 用例验证 | `truncated_utf8_tail_keeps_the_valid_prefix_but_rejects_invalid_bytes`（1935）、`many_tiny_lines_have_a_structural_memory_budget`（1963）、`binary_marker_inside_text_does_not_hide_a_text_diff`（1975）、`line_patch_stages_one_added_line_and_keeps_the_deletion_unstaged`（2048）、`line_patch_deletes_one_line_without_adding_the_paired_one`（2062）、`line_patch_spans_hunks_and_recounts_each_header`（2071）、`reverse_line_patch_unstages_one_line_and_keeps_the_other_addition`（2083）、`selected_hunk_patch_keeps_header_and_excludes_the_other_hunk`（2206）、`diff_pages_preserve_lines_and_hunk_boundaries`（2218）、`no_newline_marker_stays_in_the_hunk`（2267）、`binary_and_nul_have_no_text_hunks`（2288）、`hunk_body_dash_and_plus_markers_are_stageable_changes`（2309）、`numstat_distinguishes_binary`（2354）、`numstat_list_keeps_rename_on_the_new_path_and_binary_blank`（2360）、`parse_diff_preserves_crlf_and_lf_line_ending_metadata`（2383） |
| `git/preview.rs` | 图片与压缩包预览的类型识别和上限 | `image_archive_and_limits`（497） |
| `git/preview.rs` | LFS 文件的下载与缓存，不改工作区 | `lfs_missing_download_and_cached_content_preserve_worktree`（592） |
| `git/range_files.rs` | 区间文件列表的分段解析 | `name_status_parser_handles_renames_and_split_records`（467） |
| `git/reflog.rs` | 操作记录的动作分类与时间解析 | `parses_reflog_records_with_actions_and_times`（454） |
| `git/resolve.rs` | 合并探测次数，冲突路径去重，未完成操作的识别与提示文字，修订预览字段 | `idle_merge_probe_scans_status_once_and_batches_marker_paths`（6676）、`merge_tree_conflict_output_lists_unique_paths`（6852）、`sequencer_todo_operation_only_reports_unfinished_known_instructions`（7424）、`rebase_in_progress_is_reported_without_actions`（7712）、`abort_note_names_the_full_total_when_the_list_is_cut`（8388）、`amend_preview_returns_full_message_files_paths_and_token`（9640） |
| `git/sizes.rs` | 大目录的对象大小批量读取，以及写入期间读取结果一致 | `large_tree_and_index_reads_match_inside_and_outside_write_guard`（385） |
| `git/sizes.rs` | 对象大小输出的解析 | `parses_sizes_missing_and_non_blobs_in_order`（480） |
| `git/sizes.rs` | 大小文字格式 | `formats_sizes_like_the_interface`（551） |
| `git/sizes.rs` | 状态列表中二进制文件改动前后的大小 | `status_requests_cover_both_sides_and_follow_renames`（576） |
| `git/stream.rs` | 流式输出的跨块分割与单条上限 | `splitter_handles_records_across_chunks_and_trailing_record`（636） |
| `git/stream.rs` | 进度回报的频率 | `throttle_reports_every_thousand_or_interval`（673） |
| `git/stream.rs` | 超过缓冲上限的大输出逐条读取 | `streams_far_more_than_the_buffered_limit_without_accumulating`（737） |
| `git/submodule.rs` | 子模块差异与内容相似的普通文本的区分 | `recognises_gitlink_diffs_only`（336） |
| `git/sync.rs` | 默认分支推断，已合并标记，推送到指定远程，新建与异名上游，游离 HEAD 拉取说明，读取 `pull.rebase`，提交并推送的选项 | `branch_remote_config_lists_only_branches_on_that_remote`（5839）、`detached_pull_keeps_the_existing_explanation`（5963）、`fetch_branches_returns_discovered_and_pruned_refs_with_current_snapshot`（6402）、`push_to_named_remote_reaches_the_second_remote_without_moving_upstream`（6416）、`create_upstream_pushes_new_remote_branch_and_tracks_it`（6884）、`set_upstream_to_differently_named_branch_and_push_reaches_it`（6915）、`upstream_name_match_only_for_same_named_branch`（6961）、`default_branch_prefers_origin_head_then_main_master_develop`（6974）、`branch_state_default_follows_origin_head_without_rewriting_commits`（7069）、`branch_state_marks_branches_contained_in_local_and_remote_main`（7136）、`remote_branch_merged_on_server_counts_even_when_local_main_is_behind`（7179）、`parses_tracking_counts_and_gone_upstreams`（7274）、`tracking_reports_ahead_behind_after_fetch_and_updates_branch_without_switching`（7322）、`pull_config_hint_reads_pull_rebase_without_changing_it`（7651）、`commit_and_push_with_options_and_worktree_modes_work_on_real_git`（7959） |
| `git/tag_ops.rs` | 大量标签分批拉取的切分 | `fetch_batches_split_by_count_and_length`（1433） |
| `git/tags.rs` | 标签的说明、签名标记与目标提交等列表字段 | `tag_list_reads_kind_tagger_body_signature_and_target_commit`（714） |
| `git/tags.rs` | 标签按版本号排序 | `tag_list_orders_versions_numerically_highest_first`（888） |
| `git/task.rs` | 单文件读取不受其他大量改动影响 | `single_file_reads_do_not_scan_unrelated_worktree_changes`（1259） |
| `git/task.rs` | 任务范围排除快进拉取的内容，变基重放后只留本地提交 | `task_scope_excludes_fast_forward_pull_but_keeps_subsequent_edits`（1283）、`task_scope_keeps_only_local_commit_replayed_by_pull`（1310） |
| `git/task.rs` | 导入内容与本地修改有目录级冲突时的回退 | `task_scope_falls_back_cleanly_on_tree_level_import_conflict`（1423） |
| `git/task.rs` | 只有提交、改名与删除、空任务的展示 | `task_review_committed_only_has_no_uncommitted_state`（1552）、`task_review_reports_rename_and_delete`（1582）、`task_review_empty_task_is_not_an_error`（1612） |
| `git/text_cursor.rs` | 大文件翻页位置缓存的版本与上限 | `positions_are_versioned_and_bounded_without_retaining_contents`（68） |
| `lib.rs` | 编辑菜单快捷键，返回事件字段名，主仓库与附属工作区的审查状态分开读取，设置接口的工具迁移 | `system_edit_items_do_not_open_search_or_commit`（872）、`review_states_are_read_from_main_and_linked_roots_independently`（5078）、`cliora_return_sent_serializes_in_camel_case`（5094）、`get_settings_returns_migrated_external_tools`（5819） |
| `remote_worktree.rs` | 读取已安装组件判断兼容性，不运行它 | `compatibility_probe_reads_the_installed_binary_without_running_it`（4618） |
| `remote_worktree.rs` | 远端差异翻页：对端游标原样传回，对端未给时本地推导 | `v2_diff_passes_the_peer_cursor_through_instead_of_deriving_one`（5544）、`v2_diff_derives_a_local_cursor_only_when_the_peer_omits_its_own`（5579） |
| `security.rs` | 窗口装饰配置 | `window_config_is_frameless_on_windows_and_decorated_on_macos`（390） |
| `state.rs` | 各设置项的默认值、逐项持久化与旧数据兼容 | `recent_keeps_same_name_different_paths_and_survives_reload`（1186）、`remote_checkout_preferences_and_routes_survive_restart_independently`（1204）、`tags_view_defaults_on_for_new_users_and_keeps_old_and_explicit_settings`（1294）、`titlebar_navigation_defaults_off_and_persists_explicit_toggle`（1318）、`old_file_defaults_pull_to_merge_and_branch_groups_on`（1343）、`auto_fetch_defaults_off_and_only_accepts_offered_intervals`（1390）、`change_requests_toggle_survives_restart_and_leaves_other_settings`（1447）、`theme_defaults_to_dark_and_keeps_three_states_on_disk`（1499）、`keybindings_persist_atomically_and_default_when_missing`（1742）、`identity_profiles_persist_and_old_state_without_fields_loads`（1770）、`external_tools_new_fields_default_when_old_state_has_only_slots`（1820）、`tag_sort_and_history_menu_mode_default_and_persist_with_legacy_compat`（1876）、`diff_algorithm_defaults_to_myers_and_persists_across_reopen`（1959）、`experimental_workbench_defaults_off_and_persists_with_legacy_compat`（2110） |
| `terminal.rs` | macOS 终端以登录方式启动 | `macos_shells_load_login_environment`（1785） |
| `terminal.rs` | 本机终端类型探测不重复 | `detected_profiles_are_unique_and_point_at_existing_programs`（1792） |
| `update.rs` | 更新检查的事件字段与不可用时静默 | `install_supported_covers_all_three_values`（96）、`auto_check_is_silent_when_updater_unavailable`（112）、`emit_payload_is_camel_case_with_install_supported`（128）、`update_install_supported_command_matches_event_source`（153） |
| `watch.rs` | 文件变化的去抖时长 | `debounce_waits_for_a_quiet_period`（334） |
| `watch.rs` | 同一批写入合并刷新，停止监听后不再回报 | `watcher_coalesces_events_and_stops`（587） |
| `workspaces.rs` | 项目发现时跳过不同大小写的 Git 目录 | `discovery_ignores_metadata_with_the_volumes_actual_casing`（1174） |
| `workspaces.rs` | 重复打开已关联项目的链接时直接续接 | `workspace_link_reports_a_linked_project_once_and_keeps_membership_untouched`（1531） |

上表的概括没有写出其中的拒绝断言。以下输入现在没有用例验证会被拒绝，改动对应代码后需要人工核对：

| 基线文件 | 不再验证的拒绝 | 原用例 |
| --- | --- | --- |
| `git/sync.rs` | 设置上游时拒绝以 `-` 开头的名称（`-origin/x`，`upstream_invalid`）和不存在的远程分支（`upstream_missing`） | `set_upstream_to_differently_named_branch_and_push_reaches_it`（6915） |
| `external_tools.rs` | 计算启动目录时拒绝 `../escape`（`invalid_path`） | `launch_dir_resolves_file_parent_directory_and_missing_paths`（1849） |
| `external_tools.rs` | 保存配置时拒绝类别不符的默认项、指向不存在工具的默认项和重复的工具标识（`external_tool_invalid_config`） | `validation_saves_new_structure_and_checks_default_kinds`（1635） |
| `git/history.rs` | `range:` 范围拒绝非完整提交号（`range:HEAD~1`，`invalid_revision`） | `range_scope_lists_only_commits_after_the_baseline`（6728） |
| `git/history.rs` | 对比文件清单和单文件差异拒绝非完整提交号（`HEAD`，`invalid_revision`），起点不存在时报 `commit_missing` | `containing_branches_and_range_diffs_answer_where_a_commit_lives`（6670）、`resolve_revision_and_compare_validate_base_and_as_text`（8377） |

解析版本时拒绝 `--all` 原在 `resolve_revision_and_compare_validate_base_and_as_text` 中，T4 已补回为 `git_arguments_cannot_be_injected` 的步骤 `revision_input_rejects_options_and_whitespace`，直接核对 `validate_revision_input`。

## 平台与待确认项

- Windows 专有步骤（写入绑定、回收站、SSH 默认配置、子进程窗口）与 Linux 专有步骤（不支持原子交换时的回退、XDG 回收站）未在本机运行，**待 CI 确认**。
- 本机用交叉编译的 clippy 检查 `x86_64-pc-windows-gnu`，桌面与远端都没有警告，补回步骤后已重新检查。`x86_64-unknown-linux-gnu` 只在补回步骤之前检查过，使用占位的 C 编译器和 pkg-config。补回的步骤没有 Linux 专有条件。交叉检查只证明类型与引用正确。
- 保留用例中有几处条件不满足时提前结束：无法创建链接，或以 root 运行。这些是原有行为，未改动。

## 运行记录

本机 macOS（arm64，8 核），补回步骤后各运行一次，没有设置 `LC_ALL` 与 `LANG`：

| 命令 | 结果 | 用时 |
| --- | --- | --- |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml` | 86 通过，1 忽略，0 失败 | 测试 104.4 秒 |
| `cargo test --locked --manifest-path remote-agent/v2/Cargo.toml` | 17 通过，0 失败 | 测试 35.1 秒 |
| 两个清单各自的 `cargo clippy --locked --all-targets -- -D warnings` | 通过 | |

用时为单次结果，不作为提速依据。补回步骤前桌面测试为 62.0 秒，两次的机器负载不同，没有单独测量差异来源。

`scripts/remote-worktree/verify-desktop-parity.mjs` 按名称运行真机用例，用例改为忽略后需要 `--ignored`，T4 已加上。

## 逐文件去向

### remote-agent/v2/src/journal_identity.rs

原 1 项，保留 1 项，删除 0 项，现有用例 0 个。

- 并入 `journal_identity_is_stable_and_isolated`：`persisted_identity_distinguishes_stores_and_preserves_corruption`

### remote-agent/v2/tests/protocol.rs

原 114 项，保留 92 项，删除 22 项，现有用例 17 个。

- 并入 `remote_browsing_and_copy_are_read_only_and_bounded`：`remote_file_copy_pages_keep_one_file_version`、`remote_file_copy_accepts_only_links_to_ordinary_repository_files`、`list_directory_browses_without_a_repository_session_and_never_writes`、`list_directory_caps_entries_and_marks_truncation`、`list_directory_preserves_symlink_targets_and_skips_unusable_names`、`list_directory_reports_unreadable_directories_with_a_reason`
- 并入 `provisioning_recovers_without_replaying`：`pre_open_create_and_clone_recover_through_the_same_worktree_identity`、`pre_open_provision_refuses_to_reopen_a_replacement_as_its_result`、`pre_open_clone_control_follows_the_original_process_and_checks_identity`、`pre_open_old_operations_never_replay_but_new_intents_can_reuse_vacated_paths`、`pre_open_provision_never_writes_a_directory_replaced_during_git_provisioning`
- 并入 `handshake_and_frames_reject_unknown_input`：`handshake_reports_v2_capabilities_and_rejects_v1_frames`、`every_advertised_capability_has_a_handler`、`worktree_remove_rejects_fields_it_does_not_understand`、`every_op_rejects_execution_fields`、`an_oversized_request_is_rejected_without_execution`、`an_out_of_range_event_cursor_is_answered_without_panicking`、`hello_declares_core_git_enhancement_capabilities_and_features`、`hello_declares_the_tag_config_ignore_and_discard_backup_capabilities`、`history_multi_branch_union_and_injection_guards_protocol`
- 并入 `journal_identity_is_stable_and_isolated`：`journal_identity_survives_concurrent_start_and_forwarded_environment_changes`、`agent_state_stays_apart_from_v1_install_and_desktop_settings`
- 并入 `replaced_repositories_are_rejected`：`linked_worktree_removal_checks_the_confirmed_target_and_preserves_refs`、`requests_reject_replacing_an_open_worktree_at_the_same_path`、`requests_verify_git_identity_when_the_worktree_root_stays_in_place`、`requests_reject_retargeting_the_common_git_directory`
- 并入 `commits_leave_receipts_and_stale_tokens_write_nothing`：`stage_and_commit_write_real_git_state_and_leave_queryable_receipts`、`stale_state_token_is_rejected_without_writing_the_index`、`stale_repository_state_distinguishes_file_edit_conflicts`
- 并入 `receipts_are_never_replayed`：`a_registered_receipt_left_by_a_crash_is_never_replayed`、`a_checkout_after_commit_cannot_turn_an_unrelated_head_into_a_push_receipt`、`an_unreadable_receipt_blocks_a_repeat_write`、`receipts_survive_reconnect_and_registered_ones_stay_pending`、`branch_and_tag_writes_return_the_shared_state_and_replay_receipts`、`ignore_rules_write_to_the_selected_repository_target_and_replay_once`
- 并入 `locks_and_hook_failures_are_reported_once`：`a_second_process_holding_the_repo_lock_blocks_writes`、`a_failing_hook_keeps_the_receipt_failed_and_is_never_reenacted`、`an_index_lock_is_reported_without_touching_the_repository`
- 并入 `concurrent_requests_and_cancellation_stay_separate`：`two_requests_in_flight_are_answered_by_id`、`cancel_stops_an_in_flight_fetch_and_leaves_the_result_unknown`、`cancel_reports_unknown_targets_and_leaves_the_repository_usable`
- 并入 `task_binding_rejects_other_baselines_and_worktrees`：`a_bound_task_keeps_history_and_files_available_and_pages_the_net_diff`、`review_binding_rejects_bad_baselines_and_a_different_worktree`
- 并入 `remote_sync_keeps_partial_effects_and_leases`：`fetch_push_and_pull_run_real_git_on_the_remote_side`、`force_push_with_lease_refuses_unseen_remote_commits_and_overwrites_after_refresh`、`a_configured_push_can_update_one_ref_and_fail_another`、`a_divergent_pull_keeps_its_fetch_effect_without_advancing_the_checkout`、`a_dirty_pull_keeps_fetched_refs_and_the_users_worktree_bytes`、`batch_sync_preview_and_apply_use_receipts_and_only_fast_forward`、`submodules_are_listed_and_updated_with_receipts_and_dirty_refusal`、`remote_management_renames_sets_push_url_and_removes_after_preview`、`a_failed_pull_can_clear_fetch_head_without_changing_tracking_refs`、`failed_upstream_association_keeps_the_completed_fetch_phase`、`upstream_and_remote_branch_writes_go_through_shared_sync`、`tag_fetch_pulls_single_and_all_tags_without_clobbering_local_ones`
- 并入 `irreversible_remote_writes_leave_receipts`：`reflog_lists_previews_and_restores_with_reset_keep`、`interactive_rebase_plans_rewrites_and_continues_through_the_agent_editor_helper`、`discard_hunks_lines_and_stash_pop_write_with_receipts`、`remote_agent_supports_r1_reset_r2_squash_r3_stash_options_and_r4_commit_options`、`git_ux_enhancements_r1_to_r4_and_r6_full_remote_parity_with_receipts`、`tag_move_keeps_the_kind_checks_the_expected_object_and_leaves_a_receipt`、`tag_push_force_overwrites_only_under_a_matching_lease`、`discard_backups_are_listed_and_restored_with_conflict_confirmation`、`patch_stages_only_the_selected_hunk_and_unstage_restores_the_index`、`patch_stages_only_the_selected_line_and_unstage_restores_the_index`、`stash_save_apply_and_delete_round_trip_through_the_agent`、`merge_conflict_blocks_completion_until_the_conflict_is_resolved`、`cherry_pick_undo_and_revert_write_real_commits`、`linked_worktrees_are_listed_and_removable_from_the_agent`、`worktrees_are_created_and_removed_with_their_branches_through_the_agent`、`destructive_previews_use_real_git_evidence_without_writing`
- 并入 `publishing_pins_the_commit_and_destination`：`resumed_pushes_use_each_original_commit_and_effective_push_destination`、`first_publish_keeps_the_pushed_effect_when_upstream_config_is_locked`、`first_publish_pins_the_commit_even_if_the_branch_advances_during_planning`、`a_successful_push_stays_completed_when_the_git_status_readback_fails`、`publish_with_an_empty_remote_uses_the_only_configured_destination`、`first_publish_sets_upstream_config_in_a_single_branch_clone`、`first_publish_leaves_an_independent_upstream_configuration_untouched`
- 并入 `shared_parity_scenarios_drive_the_remote_agent`：`shared_parity_scenarios_drive_the_remote_agent`
- 并入 `remote_file_writes_check_versions_and_boundaries`：`file_effects_survive_failed_status_refreshes_with_pending_receipts`、`saving_a_file_requires_the_expected_content_version`、`folder_writes_create_copy_move_and_delete_leave_receipts`、`file_writes_stay_inside_the_worktree`、`file_edit_preserves_bom_crlf_and_unix_permissions`、`ignore_files_detect_conflicts_and_ignored_tracked_files_can_be_untracked`
- 并入 `remote_terminals_and_events_survive_only_their_session`：`change_events_carry_repo_and_merge_bursts`、`watch_unavailable_degrades_to_explicit_refresh_only`、`remote_pty_supports_create_attach_input_resize_restart_and_close`、`a_reconnected_agent_reports_previous_pty_sessions_as_unknown`、`terminal_close_cannot_reach_a_session_from_another_repository`
- 并入 `remote_credentials_never_reach_journals_or_listings`：`sync_writes_accept_a_one_shot_credential_and_never_journal_it`、`git_config_list_all_redacts_secrets_and_reports_scope_and_origin`
- 删除 22 项，行为不再自动验证，见上文清单。

### atomic.rs

原 5 项，保留 5 项，删除 0 项，现有用例 1 个。

- 并入 `atomic_writes_replace_fully_or_leave_no_trace`：`replaces_existing_file_and_removes_temp`、`failed_replace_drops_temp_only_while_the_original_still_exists`、`streaming_file_replaces_target_only_on_commit`、`streaming_file_dropped_without_commit_leaves_no_trace`、`streaming_file_failures_leave_no_trace`

### change_request/tests/create_cases.rs

原 19 项，保留 15 项，删除 4 项，现有用例 2 个。

- 并入 `tokens_never_reach_untrusted_or_changed_targets`：`changes_to_prepared_source_are_rejected_before_token_access`
- 并入 `creating_a_change_request_reports_every_outcome`：`github_enterprise_create_sends_bearer_and_accepts_201_link`、`gitlab_create_sends_private_token_and_accepts_201_link`、`gitea_create_sends_token_header_and_accepts_201_link`、`ordinary_failures_are_classified_and_never_fall_back`、`post_timeout_after_send_reports_unknown_result`、`oversized_response_is_stopped_before_parsing`、`platform_error_text_is_redacted_before_reaching_the_user`、`gitlab_api_and_web_lock_current_project_id_for_forked_repos`
- 并入 `web_fallback_opens_only_when_the_platform_cannot_create`：`only_method_not_allowed_or_not_implemented_opens_the_web_fallback`、`create_404_with_missing_list_route_falls_back`、`create_404_with_usable_or_unclear_list_route_never_falls_back`、`route_probe_network_failure_never_falls_back`、`missing_token_or_broken_store_never_opens_web`、`repository_meta_failure_is_ordinary_and_never_falls_back`
- 删除 4 项，行为不再自动验证，见上文清单。

### change_request/tests/local_cases.rs

原 7 项，保留 4 项，删除 3 项，现有用例 0 个。

- 并入 `tokens_never_reach_untrusted_or_changed_targets`：`remote_location_rejects_untrusted_inputs`、`insecure_plain_http_instances_never_receive_tokens`
- 并入 `web_fallback_opens_only_when_the_platform_cannot_create`：`fallback_urls_encode_components_and_degrade_when_too_long`、`opener_failure_never_reports_created_or_fallback_success`
- 删除 3 项，行为不再自动验证，见上文清单。

### change_request/tests/prepare_cases.rs

原 9 项，保留 8 项，删除 1 项，现有用例 1 个。

- 并入 `tokens_never_reach_untrusted_or_changed_targets`：`disabled_switch_blocks_every_command_before_credentials_or_network`、`source_not_on_remote_is_refused_without_platform_request`、`ssh_remote_without_instance_confirmation_fails_closed`、`token_status_is_isolated_per_instance_and_never_returns_secret`、`token_save_and_delete_use_the_instance_key`、`ambiguous_remotes_return_choices_before_any_platform_request`、`detached_and_unborn_branches_are_refused`、`discovery_discards_error_pages_and_shares_one_deadline`
- 删除 1 项，行为不再自动验证，见上文清单。

### cli.rs

原 5 项，保留 2 项，删除 3 项，现有用例 1 个。

- 并入 `launch_arguments_and_exit_requests_are_strict`：`internal_flags_and_deep_links_keep_priority`、`rejects_ssh_unknown_options_multiple_args_and_invalid_inputs`
- 删除 3 项，行为不再自动验证，见上文清单。

### cliora.rs

原 26 项，保留 18 项，删除 8 项，现有用例 1 个。

- 并入 `cliora_links_and_receipts_are_validated`：`rejects_foreign_scheme_host_and_fragment`、`rejects_duplicate_unknown_meta_and_encoded_params`、`rejects_bad_ids_and_oids`、`rejects_relative_and_home_paths`、`inbound_validation_rejects_mismatched_event_fields`、`inbound_validation_rejects_v1_and_malformed_meta`、`sources_are_bounded_without_evicting_and_require_exact_identity`、`shared_v3_fixtures_cover_requests_and_outbound_validation`、`return_revisions_are_source_bound_and_released_sources_expire`、`native_snapshots_keep_independent_git_results_and_ordered_returns`、`rejects_v1_and_other_versions_without_fallback`、`rejects_oversized_input`、`refuses_incomplete_results`、`inbound_events_accept_a_single_trailing_slash_only`、`source_version_controls_every_receipt_and_return`、`feedback_preparation_reads_the_accepted_source_revision_and_head`、`rejected_duplicates_cannot_restage_or_consume_capacity`、`webview_restore_expires_only_unaccepted_opens_and_keeps_capacity_visible`
- 删除 8 项，行为不再自动验证，见上文清单。

### cliora_feedback.rs

原 10 项，保留 10 项，删除 0 项，现有用例 1 个。

- 并入 `feedback_files_are_private_bounded_and_not_overwritten`：`prepare_writes_a_private_verified_file`、`a_second_prepare_of_the_same_feedback_id_fails_without_overwriting`、`a_symlinked_target_is_rejected`、`a_symlinked_directory_is_rejected`、`comment_limits_are_enforced_before_any_file_is_written`、`url_carries_only_identifiers_and_never_the_body_or_path`、`shared_fixture_holds_on_this_side`、`oversized_serialized_file_is_not_published`、`duplicate_comment_ids_and_bad_anchors_are_rejected`、`schema_rejects_extra_fields_and_oversized_files`

### exit_guard.rs

原 1 项，保留 1 项，删除 0 项，现有用例 0 个。

- 并入 `launch_arguments_and_exit_requests_are_strict`：`repeated_close_and_quit_share_request_but_late_answers_are_invalid`

### external_tools.rs

原 15 项，保留 3 项，删除 12 项，现有用例 1 个。

- 并入 `external_tools_launch_without_a_shell_and_reject_unsafe_targets`：`validates_placeholders_and_rejects_unsafe_config`、`launches_controlled_double_without_shell_and_cleans_diff_temps`、`resolve_inside_rejects_broken_symlink_escaping_repo`
- 删除 12 项，行为不再自动验证，见上文清单。

### external_tools/jetbrains.rs

原 14 项，保留 3 项，删除 11 项，现有用例 0 个。

- 并入 `external_tools_launch_without_a_shell_and_reject_unsafe_targets`：`toolbox_cmd_is_parsed_as_text_and_untrusted_targets_are_rejected`、`toolbox_shell_script_is_parsed_as_text_and_untrusted_targets_are_rejected`、`toolbox_script_targets_outside_jetbrains_dirs_need_matching_product_info`
- 删除 11 项，行为不再自动验证，见上文清单。

### external_tools/jetbrains/registry.rs

原 3 项，保留 0 项，删除 3 项，现有用例 0 个。
- 删除 3 项，行为不再自动验证，见上文清单。

### external_tools/presets.rs

原 3 项，保留 0 项，删除 3 项，现有用例 0 个。
- 删除 3 项，行为不再自动验证，见上文清单。

### git/activity.rs

原 3 项，保留 1 项，删除 2 项，现有用例 0 个。

- 并入 `credentials_are_scoped_and_never_recorded`：`enforces_ring_buffer_cap_repo_isolation_and_redaction`
- 删除 2 项，行为不再自动验证，见上文清单。

### git/advice.rs

原 2 项，保留 2 项，删除 0 项，现有用例 0 个。

- 并入 `credentials_are_scoped_and_never_recorded`：`classifies_auth_permission_network_and_hides_tokens`
- 并入 `force_push_always_carries_a_matching_lease`：`classifies_divergence_without_treating_it_as_success`

### git/bisect.rs

原 4 项，保留 4 项，删除 0 项，现有用例 1 个。

- 并入 `bisect_converges_restores_and_rejects_unsafe_starts`：`bisect_converges_and_resets_to_original_branch`、`bisect_takes_over_external_session_and_supports_skip_and_blocks_discard`、`bisect_start_rejects_dirty_same_commit_reversed_range_and_stale`、`bisect_mark_handles_exit_code_2_when_only_skipped_commits_remain`

### git/blame.rs

原 5 项，保留 3 项，删除 2 项，现有用例 0 个。

- 并入 `history_search_rename_and_blame_reads`：`blames_worktree_lines_including_uncommitted_and_reports_untracked`
- 并入 `git_arguments_cannot_be_injected`：`blame_options_become_read_only_flags_before_the_path_separator`、`blame_at_revision_puts_the_oid_before_the_path_separator`
- 删除 2 项，行为不再自动验证，见上文清单。

### git/changelog.rs

原 9 项，保留 0 项，删除 9 项，现有用例 0 个。
- 删除 9 项，行为不再自动验证，见上文清单。

### git/changes.rs

原 27 项，保留 23 项，删除 4 项，现有用例 3 个。

- 并入 `partial_staging_moves_only_the_selected_changes`：`partial_hunk_commit_keeps_the_other_hunk_in_the_worktree`、`dash_and_plus_hunk_can_be_staged_without_the_other_hunk`、`line_stage_writes_only_the_selected_line`、`line_stage_spans_hunks_without_touching_the_other_lines`、`line_unstage_reverses_only_the_selected_addition`、`line_stage_keeps_crlf_bytes`、`oversized_hunk_is_rejected_but_other_complete_hunks_remain_stageable`、`line_stage_keeps_adjacent_lines_independent`、`stage_and_unstage_over_500_deleted_files_via_stdin_and_idempotent_restage`
- 并入 `unsafe_or_stale_patches_are_rejected_without_writing`：`stale_patch_is_rejected_and_refreshed_without_writing`、`truncated_hunk_and_index_lock_do_not_write`、`line_stage_rejects_stale_binary_and_whole_file_changes`、`line_stage_rejects_no_newline_and_truncated_hunks`、`discard_patch_rejects_staged_untracked_binary_truncated_and_stale`、`custom_algorithm_and_context_stage_unstage_discard_and_reject_stale_or_full_file`、`next_user_request_is_not_blocked_by_an_in_flight_diff`
- 并入 `commits_succeed_or_keep_the_draft_and_index`：`signing_failure_is_reported_as_signing_failed_and_keeps_the_index`、`commit_failures_keep_the_draft_and_index`、`initial_commit_crlf_newline_and_special_paths`、`commit_options_support_signoff_allow_empty_no_verify_and_accurate_error_classification`、`signing_failure_detection_covers_gpg_and_ssh_messages`
- 并入 `discard_touches_only_its_target_and_can_be_restored`：`discard_hunks_removes_only_target_hunk_and_advances_generation`、`discard_lines_removes_only_selected_lines_inside_hunk`
- 删除 4 项，行为不再自动验证，见上文清单。

### git/clean.rs

原 2 项，保留 2 项，删除 0 项，现有用例 1 个。

- 并入 `clean_removes_only_selected_untracked_paths`：`clean_preview_distinguishes_dirs_and_ignored_and_skips_nested_repo`、`clean_untracked_removes_only_selected_paths_and_protects_nested_tracked_and_stale`

### git/clone_task.rs

原 2 项，保留 2 项，删除 0 项，现有用例 0 个。

- 并入 `clone_never_overwrites_and_can_be_cancelled`：`clone_cancel_is_scoped_and_stale_ids_cannot_cancel_opening`
- 并入 `credentials_are_scoped_and_never_recorded`：`only_known_progress_is_forwarded_across_chunks`

### git/command.rs

原 9 项，保留 8 项，删除 1 项，现有用例 1 个。

- 并入 `git_arguments_cannot_be_injected`：`repo_commands_keep_paths_as_single_arguments`、`force_push_command_only_carries_a_lease_with_an_expected_value`、`remote_management_commands_separate_options_from_names`、`t2_core_git_commands_preserve_safety_invariants`、`history_log_defaults_to_head_and_keeps_author_out_of_grep`、`history_log_supports_pickaxe_regex_case_and_topology_flags`、`git_config_and_commit_template_commands_use_parameter_arrays`、`diff_algorithm_and_multi_branch_history_commands_are_well_formed`
- 删除 1 项，行为不再自动验证，见上文清单。

### git/config.rs

原 9 项，保留 8 项，删除 1 项，现有用例 1 个。

- 并入 `git_config_and_identity_reject_secrets_and_invalid_values`：`whitelist_rejects_credential_and_arbitrary_keys`、`manages_global_and_local_whitelisted_config_with_effective_sources`、`config_metadata_validates_kinds_and_explicit_empty_values`、`list_all_redacts_sensitive_keys_and_secret_values`、`reads_commit_template_with_missing_and_size_limit_guards`、`parses_scoped_entries_with_system_values_and_origins`、`reads_system_values_without_repository_and_lists_all_config`、`writes_new_keys_with_typed_validation_empty_values_and_missing_paths`
- 删除 1 项，行为不再自动验证，见上文清单。

### git/credential.rs

原 6 项，保留 6 项，删除 0 项，现有用例 1 个。

- 并入 `credentials_are_scoped_and_never_recorded`：`auth_target_is_found_in_git_failures_without_userinfo`、`sync_env_needs_a_target_and_scopes_to_it`、`env_scopes_header_to_the_origin_and_never_touches_args`、`rejects_empty_multiline_and_non_http`、`approve_input_is_one_credential_block`、`origin_is_scheme_and_host_only`

### git/diff_cache.rs

原 1 项，保留 1 项，删除 0 项，现有用例 0 个。

- 并入 `stale_history_reads_are_isolated`：`cache_is_lru_versioned_and_does_not_retain_oversized_parsed_data`

### git/discard_backup.rs

原 12 项，保留 12 项，删除 0 项，现有用例 2 个。

- 并入 `discard_touches_only_its_target_and_can_be_restored`：`file_discard_backs_up_worktree_index_and_untracked_then_restores`、`restore_reports_conflicts_and_overwrites_only_confirmed_paths`、`renamed_discard_restores_index_removal_of_original`、`hunk_discard_is_backed_up_and_restorable`、`quote_path_escapes_quotes_and_backslashes`、`ls_files_parsing_keeps_stage_and_paths_with_spaces`
- 并入 `discard_stops_when_a_safe_backup_is_impossible`：`discard_stops_before_mutation_if_manifest_cannot_be_saved`、`failed_discard_leaves_no_backup_and_expired_backups_are_hidden`、`ids_are_numeric_and_reject_traversal`、`restore_paths_cannot_target_the_git_directory`、`prune_drops_expired_and_keeps_the_newest_fifty`、`select_targets_skips_over_budget_and_non_files`

### git/document.rs

原 19 项，保留 12 项，删除 7 项，现有用例 1 个。

- 并入 `documents_are_versioned_and_reject_untrusted_sources`：`document_versions_preserve_original_text_and_pin_head`、`document_source_from_another_repository_is_rejected`、`document_rejects_metadata_traversal_git_symlinks_and_stale_requests`、`document_url_allows_web_only_and_never_accepts_credentials`、`document_remote_images_are_explicit_typed_and_credential_free`、`document_remote_streamed_body_is_capped_without_content_length`、`document_rejects_worktree_parent_symlinks`、`document_index_snapshot_rejects_changed_related_resource`、`document_historical_resources_never_fall_back_to_worktree`、`document_read_session_cancellation_spans_steps_without_holding_permits`、`document_remote_timeout_and_redirect_budget_are_bounded`、`document_remote_cancellation_only_affects_its_own_request`
- 删除 7 项，行为不再自动验证，见上文清单。

### git/files.rs

原 102 项，保留 59 项，删除 43 项，现有用例 9 个。

- 并入 `edit_save_never_overwrites_a_concurrent_change`：`edit_save_falls_back_with_one_overwrite_only_for_unsupported_exchange`、`edit_save_fallback_rejects_a_late_conflicting_version_before_overwriting`、`edit_save_fallback_preserves_the_draft_when_rename_reports_an_ambiguous_failure`、`edit_save_fallback_keeps_a_separate_draft_after_an_in_place_write`、`edit_save_detects_same_length_external_change_without_overwriting`、`edit_save_rechecks_digest_and_identity_after_the_draft_is_synced`、`edit_save_keeps_both_versions_when_publication_displaces_a_late_writer`、`edit_save_marks_failed_post_publication_verification_as_unconfirmed`、`edit_save_rejects_files_that_stop_being_editable_after_the_snapshot`、`edit_save_write_failures_keep_the_original_file_and_generation`
- 并入 `entry_create_copy_and_move_stay_bound_to_opened_parents`：`create_stays_in_the_open_parent_after_path_replacement`、`copied_file_is_the_open_source_not_a_replacement_symlink`、`move_uses_open_source_and_target_parents_after_replacement`、`entry_create_copy_and_move_return_same_generation_status_without_git_writes`、`entry_operations_reject_conflicts_unsafe_paths_and_special_targets`、`entry_operations_refuse_a_gitdir_without_a_git_name`、`entry_write_failures_and_stale_requests_do_not_change_disk_or_generation`、`failed_copy_cleans_nested_readonly_temporary_directories`
- 并入 `trash_failures_never_claim_success`：`trash_adapter_receives_the_open_target_after_parent_replacement`、`trash_adapter_failures_preserve_files_directories_and_git_state`、`trash_error_after_removal_distinguishes_refresh_success_and_failure`、`trash_with_unknown_target_state_advances_generation`
- 并入 `platform_trash_keeps_the_opened_identity`：`linux_trash_moves_files_and_directories_into_the_xdg_trash`、`linux_trash_publishes_a_new_name_instead_of_overwriting`、`linux_trash_cross_volume_copy_fallback_reports_success`、`linux_trash_verification_follows_the_placement_strategy`、`delete_file_and_nonempty_directory_use_the_real_macos_trash`、`macos_trash_binds_the_open_identity_after_path_replacement`
- 并入 `directory_and_search_reads_stay_inside_the_repository`：`ignore_check_failure_is_reported_instead_of_hiding_entries`、`symlinks_are_visible_but_never_followed`、`path_search_scope_stays_inside_the_requested_directory`、`content_search_skips_symlinks_without_reading_outside_content`、`content_search_refuses_a_symlinked_parent_directory_instead_of_reading_outside`、`content_search_does_not_enter_nested_repositories`、`content_search_rejects_cancelled_and_stale_requests`、`cancelled_shutdown_rejects_filesystem_reads`、`stale_file_read_does_not_start_io`、`searches_do_not_modify_the_worktree_or_ignore_rules`
- 并入 `review_tokens_follow_content_and_reject_unsafe_paths`：`review_token_follows_content_and_both_diff_sides`、`review_token_separates_unchanged_deleted_and_untracked_paths`、`review_token_rejects_unsafe_paths_and_stale_generations`、`review_token_does_not_confirm_symlinked_content`
- 并入 `edit_refuses_links_metadata_and_foreign_roots`：`edit_snapshot_explains_every_read_only_boundary`、`edit_snapshot_and_save_refuse_symlinks`、`git_metadata_names_cover_case_trailing_dots_streams_and_short_names`、`edit_snapshot_and_save_refuse_git_metadata_aliases`、`resolved_git_metadata_is_rejected_even_without_the_lexical_guard`、`edit_snapshot_and_save_require_the_git_worktree_root`、`edit_snapshot_and_save_refuse_a_gitdir_without_a_git_name`、`edit_boundary_rejects_failed_or_mismatched_git_answers`
- 并入 `edit_save_preserves_file_format_and_git_state`：`edit_save_preserves_bom_crlf_permissions_and_final_newline`、`edit_save_keeps_lf_and_respects_missing_final_newline`、`edit_save_keeps_head_and_index_and_the_new_generation_refreshes`、`edit_save_works_in_a_linked_worktree`
- 并入 `permanent_delete_reports_partial_failure`：`permanent_delete_removes_files_and_directories_without_touching_git_metadata`、`permanent_partial_failure_advances_generation_and_reports_remaining_content`、`batch_delete_removes_thousands_of_files_in_one_lock_and_reports_absent_targets`、`batch_delete_rejects_git_metadata_without_touching_other_targets`、`batch_delete_reports_absent_targets_as_skipped_and_refreshes_once`
- 删除 41 项，行为不再自动验证，见上文清单。
- 删除 `platforms_without_descriptor_relative_writes_fail_closed`、`entry_commands_fail_closed_without_descriptor_relative_primitives`：三个平台都不编译，从未运行。

### git/gate.rs

原 4 项，保留 3 项，删除 1 项，现有用例 0 个。

- 并入 `repository_writes_are_serial_across_threads_and_processes`：`repo_write_lock_excludes_a_second_owner_and_releases_on_drop`、`stale_lock_is_reclaimed_without_waiting_for_the_deadline`、`the_same_action_cannot_enter_twice`
- 删除 1 项，行为不再自动验证，见上文清单。

### git/heads.rs

原 11 项，保留 4 项，删除 7 项，现有用例 1 个。

- 并入 `overview_reports_each_worktree_independently`：`groups_worktrees_by_main_and_reports_clean_dirty_locked_missing`、`reports_conflict_ahead_behind_and_keeps_other_items`、`marks_over_limit_items_unknown_without_fake_check_time`、`marks_status_process_and_parse_failure_as_single_item_unknown`
- 删除 7 项，行为不再自动验证，见上文清单。

### git/history.rs

原 36 项，保留 14 项，删除 22 项，现有用例 4 个。

- 并入 `stale_history_reads_are_isolated`：`immutable_diff_pages_reuse_git_and_separate_context_generation_and_text_mode`、`post_write_reads_settle_instead_of_reporting_stale`
- 并入 `history_search_rename_and_blame_reads`：`search_reads_beyond_the_loaded_page_and_keeps_parents_and_labels`、`history_filters_intersect_on_the_current_branch_without_writing`、`file_history_page_follows_the_rename_instead_of_skipping_it`、`multi_branch_history_filters_exact_union_and_rejects_injection_or_overflow`
- 并入 `stash_apply_pop_delete_and_branch`：`stash_declares_scope_keeps_records_and_checks_identity`、`applying_a_stash_keeps_it_and_conflict_does_not_invent_merge_abort`、`pop_stash_deletes_on_clean_apply_and_keeps_on_conflict`、`stash_options_support_partial_literal_staged_keep_index_and_stash_branch`、`stash_branch_refuses_dirty_overlapping_worktree_untracked_collision_and_in_progress_op`
- 并入 `stash_and_external_conflicts_are_not_merge_actions`：`stash_apply_during_an_open_merge_is_not_a_restored_conflict`
- 并入 `single_file_restore_writes_only_the_worktree`：`restore_commit_file_writes_worktree_only_and_guards_edge_cases`、`stash_count_single_file_restore_and_guards_work_end_to_end`
- 删除 22 项，行为不再自动验证，见上文清单。

### git/identity_profile.rs

原 4 项，保留 2 项，删除 2 项，现有用例 0 个。

- 并入 `git_config_and_identity_reject_secrets_and_invalid_values`：`rejects_invalid_and_secret_profiles`、`applies_profile_to_local_config_and_rejects_invalid_profiles_whole`
- 删除 2 项，行为不再自动验证，见上文清单。

### git/ignore_rules.rs

原 4 项，保留 3 项，删除 1 项，现有用例 1 个。

- 并入 `ignore_files_stay_inside_the_repository_and_detect_conflicts`：`untrack_paths_are_relative_deduplicated_and_bounded`、`reads_and_writes_ignore_files_with_hash_conflict_detection`、`lists_ignored_tracked_files_and_untracks_without_deleting`
- 删除 1 项，行为不再自动验证，见上文清单。

### git/locate.rs

原 1 项，保留 0 项，删除 1 项，现有用例 0 个。
- 删除 1 项，行为不再自动验证，见上文清单。

### git/ops.rs

原 13 项，保留 7 项，删除 6 项，现有用例 1 个。

- 并入 `opening_and_probing_never_initializes_by_accident`：`add_does_not_modify_invalid_paths_and_create_is_explicit`、`only_confirmed_non_repositories_allow_initialization`、`probe_failures_do_not_initialize_a_nested_repository`、`localized_probe_keeps_explicit_create_and_blocks_nested_init`、`unreadable_directory_probe_is_permission_and_does_not_init`、`forget_recent_removes_a_deleted_directory_without_touching_others`
- 并入 `unsafe_or_stale_patches_are_rejected_without_writing`：`state_token_tracks_head_index_and_worktree_content`
- 删除 5 项，行为不再自动验证，见上文清单。
- 删除 `change_request_gate_rejects_while_disabled_without_writing_state`：`disabled_switch_blocks_every_command_before_credentials_or_network` 验证每个命令都被开关拦下。

### git/parse.rs

原 7 项，保留 0 项，删除 7 项，现有用例 0 个。
- 删除 7 项，行为不再自动验证，见上文清单。

### git/patch.rs

原 25 项，保留 10 项，删除 15 项，现有用例 1 个。

- 并入 `patch_export_and_apply_round_trip_and_reject_unsafe_paths`：`validate_patch_text_blocks_empty_oversized_and_path_traversal`、`export_preview_and_apply_roundtrips_sql_patch_deleting_double_dash_paths`、`export_preview_and_apply_patch_work_across_worktree_index_and_three_way`、`export_patch_from_stash_includes_tracked_and_untracked_and_applies_cleanly`
- 并入 `unsafe_or_stale_patches_are_rejected_without_writing`：`truncated_hunk_cannot_be_patched`、`line_patch_rejects_headers_that_change_the_whole_file`、`line_patch_rejects_no_newline_hunks`、`line_patch_rejects_unselectable_missing_and_duplicate_picks`、`snapshot_changes_when_bytes_or_side_change`、`huge_line_preview_is_bounded_and_cannot_be_partially_staged`
- 删除 15 项，行为不再自动验证，见上文清单。

### git/preview.rs

原 3 项，保留 1 项，删除 2 项，现有用例 0 个。

- 并入 `documents_are_versioned_and_reject_untrusted_sources`：`historical_index_and_worktree_versions_are_independent`
- 删除 2 项，行为不再自动验证，见上文清单。

### git/range_files.rs

原 3 项，保留 2 项，删除 1 项，现有用例 0 个。

- 并入 `git_arguments_cannot_be_injected`：`pages_cover_the_range_with_page_stats_and_renames`
- 并入 `stale_or_cancelled_work_never_starts_or_returns`：`cancelled_jobs_do_not_return_a_page`
- 删除 1 项，行为不再自动验证，见上文清单。

### git/rebase_editor.rs

原 10 项，保留 10 项，删除 0 项，现有用例 2 个。

- 并入 `editor_process`：`editor_process`
- 并入 `interactive_rebase_follows_the_confirmed_plan`：`shell_quote_survives_spaces_and_quotes`、`helper_mode_checks_todo_and_writes_planned_messages`、`reorders_squashes_drops_and_rewords_four_commits_as_previewed`、`conflict_then_continue_keeps_the_planned_message`、`conflict_then_abort_returns_to_the_original_head_and_cleans_the_plan`、`plan_and_start_refuse_merges_detached_dirty_changed_and_published`、`build_plan_groups_squash_and_converts_messaged_picks_to_reword`、`comment_lines_survive_and_rebase_merges_config_does_not_change_the_plan`、`conflict_on_a_plain_pick_keeps_the_original_message_without_git_comments`

### git/reflog.rs

原 3 项，保留 2 项，删除 1 项，现有用例 1 个。

- 并入 `reset_and_reflog_restore_are_guarded`：`restores_the_branch_to_before_a_rebase`、`refuses_dirty_detached_changed_head_and_running_operations`
- 删除 1 项，行为不再自动验证，见上文清单。

### git/resolve.rs

原 52 项，保留 46 项，删除 6 项，现有用例 9 个。

- 并入 `merge_preview_conflict_and_hook_flow`：`tracking_preview_pins_pushed_commits_and_never_merges`、`merge_into_another_branch_switches_first_and_can_fast_forward`、`text_merge_edits_one_file_and_blocks_until_both_are_resolved`、`hook_rejection_keeps_the_resolved_file_and_message_is_not_committed`
- 并入 `merge_side_choice_abort_and_squash`：`binary_choice_and_modify_delete_follow_the_selected_side`、`dirty_worktree_is_not_merged_and_abort_restores_without_dropping_stash`、`squash_merge_supports_clean_flow_conflict_abort_with_stash_and_resolution`、`stage_parser_keeps_modify_delete_sides`、`resolve_helpers_normalize_paths_quote_index_info_and_handle_special_worktree_entries`
- 并入 `stash_and_external_conflicts_are_not_merge_actions`：`external_sequencer_and_stash_conflicts_are_not_merge_actions`、`stash_unmerged_files_resolve_without_merge_abort`
- 并入 `cherry_pick_continue_skip_and_abort`：`multi_commit_cherry_pick_continue_keeps_later_commits`、`cherry_pick_applies_oldest_first_skips_ancestors_and_abort_restores`、`sequencer_todo_with_a_later_pick_is_not_finished`
- 并入 `branch_changes_are_guarded`：`checkout_commit_detaches_and_refuses_to_overwrite`
- 并入 `rebase_continue_abort_and_refusals`：`clean_rebase_replays_unique_commits_without_pushing`、`rebase_conflict_continue_keeps_the_original_message`、`rebase_second_conflict_is_not_complete_and_abort_restores_the_tip`、`dirty_worktree_does_not_start_rebase`、`rebase_does_not_switch_when_the_target_is_another_branch`
- 并入 `undo_commit_refuses_published_or_unsafe_history`：`undo_keeps_unpushed_changes_and_refuses_unsafe_history`、`undo_refuses_root_merge_and_in_progress_before_writing`、`undo_refuses_a_commit_published_only_as_a_tag`、`undo_refuses_a_commit_still_recorded_by_an_earlier_push`、`publication_parsers_keep_unreadable_records_closed`
- 并入 `discard_touches_only_its_target_and_can_be_restored`：`discard_cancel_writes_nothing_and_confirm_keeps_the_other_file`、`discard_rename_restores_the_original_path_and_leaves_the_other_file`
- 并入 `revert_preview_partial_failure_continue_and_abort`：`revert_preview_keeps_newest_first_and_confirm_creates_reverse_commits`、`revert_allows_root_and_pushed_commits_without_pushing`、`revert_refuses_merge_detached_in_progress_stale_and_unrelated_targets`、`revert_partial_failure_stays_visible_and_blocks_new_revert_until_abort`、`revert_reports_partial_progress_and_abort_rolls_back_created_commits`、`multi_commit_revert_continue_handles_consecutive_conflicts_and_later_todo`、`revert_continue_hard_failure_reports_progress_and_abort_restores_start`、`revert_abort_restores_head_index_worktree_and_keeps_stash`
- 并入 `amend_changes_only_what_was_confirmed`：`amend_message_only_keeps_tree_and_staged_index`、`amend_including_staged_forms_new_tree_without_adding_unstaged_or_untracked`、`amend_root_keeps_tree_for_message_only_and_includes_staged_when_asked`
- 并入 `amend_refuses_unsafe_or_changed_commits`：`amend_lengths_multiline_and_invalid_message_boundaries`、`amend_rejects_no_change_stale_head_stale_token_and_new_operation`、`amend_refuses_pushed_offline_unclear_and_rechecks_push_before_write`、`amend_refuses_detached_and_merge_head`、`amend_empty_branch_reports_no_commit`、`amend_hook_identity_index_lock_and_invalid_message_keep_recoverable_state`、`amend_refuses_invalid_utf8_commit_message`
- 并入 `reset_and_reflog_restore_are_guarded`：`reset_preview_and_branch_enforce_soft_mixed_hard_and_guards`
- 删除 6 项，行为不再自动验证，见上文清单。

### git/runner.rs

原 9 项，保留 9 项，删除 0 项，现有用例 1 个。

- 并入 `child_processes_are_drained_bounded_and_reaped`：`pinned_directory_blocks_target_and_ancestor_renames`、`background_process_has_no_console_window_and_preserves_output`、`stdin_and_output_are_drained_together`、`timeout_covers_a_child_that_never_reads_stdin`、`cancelling_and_truncating_also_work_during_stdin_write`、`output_limit_stops_a_flood_of_bytes`、`shutdown_kills_a_sleeping_process`、`already_cancelled_reads_do_not_spawn_a_process`、`output_limit_reaps_the_child_before_returning`

### git/schedule.rs

原 13 项，保留 13 项，删除 0 项，现有用例 2 个。

- 并入 `stale_or_cancelled_work_never_starts_or_returns`：`cancelling_a_batch_stops_later_repositories_and_releases_its_request`、`cancel_remote_stops_a_queued_remote_write_of_that_repo_only`、`generation_change_discards_the_read_and_duplicate_ids_do_not_reenter`、`stale_generation_does_not_start_work`、`cancel_reads_stops_the_current_read_only`、`blocking_file_read_observes_cancel_and_stale_generation`、`internal_request_ids_stay_outside_the_user_sequence`、`reads_stop_at_two_concurrent_processes`、`cancel_reads_drops_waiting_reads_without_starting_git`、`blocking_file_reads_share_the_read_limit`
- 并入 `repository_writes_are_serial_across_threads_and_processes`：`same_repo_writes_are_serial_and_other_repos_can_overlap`、`prunes_idle_lanes_above_threshold_without_evicting_active_or_writing_lanes`
- 并入 `credentials_are_scoped_and_never_recorded`：`activity_log_records_run_job_and_write_guard_without_env_or_stdin`

### git/sizes.rs

原 7 项，保留 3 项，删除 4 项，现有用例 0 个。

- 并入 `git_arguments_cannot_be_injected`：`batch_omits_duplicate_and_unusable_names_without_shifting_results`、`large_tree_requests_do_not_include_index_names_or_arbitrary_revisions`、`names_with_line_breaks_are_not_requested`
- 删除 4 项，行为不再自动验证，见上文清单。

### git/stream.rs

原 10 项，保留 7 项，删除 3 项，现有用例 0 个。

- 并入 `git_arguments_cannot_be_injected`：`revisions_reject_options_and_ranges`、`job_ids_are_short_tokens`
- 并入 `child_processes_are_drained_bounded_and_reaped`：`cancelling_a_job_kills_the_child_process`、`breaking_from_the_callback_stops_the_child`、`idle_timeout_stops_a_silent_child`
- 并入 `stale_or_cancelled_work_never_starts_or_returns`：`job_registry_cancels_and_unregisters`、`long_read_lane_is_exclusive_and_cancellable_while_queued`
- 删除 3 项，行为不再自动验证，见上文清单。

### git/submodule.rs

原 5 项，保留 4 项，删除 1 项，现有用例 0 个。

- 并入 `submodule_updates_protect_dirty_and_unknown_targets`：`update_targets_refuse_unknown_conflicted_and_dirty_submodules`、`parses_every_submodule_state`、`keeps_parentheses_in_submodule_paths_without_a_describe_suffix`、`unmerged_gitlinks_are_conflicts_even_when_status_says_checked_out`
- 删除 1 项，行为不再自动验证，见上文清单。

### git/sync.rs

原 62 项，保留 47 项，删除 15 项，现有用例 11 个。

- 并入 `batch_sync_reports_each_repository_and_only_fast_forwards`：`batch_sync_pins_the_preview_and_blocks_dirty_stale_or_diverged_worktrees`、`batch_sync_fetch_does_not_touch_submodules_or_local_tags`、`batch_sync_fetch_blocks_skipped_remotes_without_marking_them_fresh`
- 并入 `clone_never_overwrites_and_can_be_cancelled`：`clone_cancel_waits_for_git_and_only_stops_its_transport`、`http_clone_sends_credential_only_as_scoped_header_and_explains_rejection`、`clone_opens_new_directory_and_refuses_to_overwrite`、`failed_clone_reports_the_residual_path`
- 并入 `http_sync_retries_once_with_a_scoped_credential`：`sync_over_http_asks_for_login_and_retries_with_one_shot_credential`、`force_push_after_auth_failure_retries_with_credential_at_the_failure_generation`、`settled_credential_keeps_permission_and_other_host_failures_as_they_are`、`sync_credential_without_target_is_refused_before_running_git`
- 并入 `remote_management_hides_secrets`：`remote_url_matches_git_and_existing_secrets_are_hidden`、`remote_rename_remove_and_push_url_update_git_config`
- 并入 `background_fetch_yields_and_reports_external_changes`：`background_fetch_skips_while_a_sync_is_running`、`background_fetch_cancel_only_targets_an_active_background_round`、`background_fetch_withholds_its_generation_after_an_external_change`、`background_fetch_own_remote_ref_writes_do_not_block_a_concurrent_push`、`background_fetch_round_still_reports_external_worktree_changes`、`watch_batches_are_owned_only_inside_a_background_round`
- 并入 `fetch_pull_and_publish_handle_divergence`：`fetch_does_not_touch_worktree_and_fast_forward_pull_refreshes`、`divergence_is_not_merged_or_force_pushed_and_duplicate_sync_is_rejected`、`publish_sets_upstream_and_commit_push_retries_only_the_push`、`diverged_pull_rebases_or_merges_after_choice_and_conflicts_abort_to_the_start`
- 并入 `worktree_creation_lock_and_removal_are_guarded`：`create_worktree_adds_branch_in_new_directory_without_touching_current_work`
- 并入 `branch_changes_are_guarded`：`branches_are_created_switched_and_protected`、`create_branch_from_creates_and_switches_atomically_and_reports_dirty_switch_failure`、`remote_branch_delete_requires_confirmation_and_preserves_tag_on_repeat`、`update_branch_refuses_diverged_branch_and_leaves_it_untouched`、`push_local_branch_is_rejected_without_force_when_remote_moved`、`start_point_accepts_known_branches_and_commit_ids_only`、`branch_remote_commands_use_argument_arrays_without_force`、`push_local_branch_pushes_non_current_branch_and_publishes_untracked_one`
- 并入 `upstream_association_never_moves_unrelated_branches`：`remote_switch_reuses_local_only_when_upstream_matches`、`remote_switch_does_not_move_head_onto_unrelated_local_branch`、`rejected_publish_associates_without_push_then_fast_forwards`、`associate_does_not_merge_or_force_when_histories_diverge`、`associate_refuses_missing_remote_branch_without_pushing`、`remote_short_name_taken_can_be_checked_out_under_a_new_name`、`opening_another_worktree_leaves_both_checkouts_unchanged`
- 并入 `force_push_always_carries_a_matching_lease`：`force_push_with_lease_previews_both_sides_and_overwrites_after_confirmation`、`force_push_with_lease_refuses_when_remote_moved_after_preview`、`force_push_with_lease_refuses_when_local_head_moved_after_preview`、`lease_guard_accepts_only_the_expected_lease`
- 并入 `submodule_updates_protect_dirty_and_unknown_targets`：`submodules_are_listed_updated_and_diffed_with_their_commits`、`submodule_update_over_http_asks_for_login_and_retries_with_one_shot_credential`、`submodule_update_is_cancelled_through_the_remote_channel`
- 并入 `switch_branch_with_stash_keep_apply_conflict_failure_and_guards`：`switch_branch_with_stash_keep_apply_conflict_failure_and_guards`
- 删除 15 项，行为不再自动验证，见上文清单。

### git/tag_ops.rs

原 9 项，保留 8 项，删除 1 项，现有用例 1 个。

- 并入 `tag_changes_require_the_expected_object`：`tag_move_keeps_kind_edits_message_and_rejects_external_changes`、`force_push_args_carry_exactly_one_tag_lease`、`tag_push_force_overwrites_only_with_a_matching_lease`、`tag_fetch_reports_missing_and_conflicts_without_overwriting`、`tag_object_message_drops_header_and_signature`、`tag_verify_reports_unsigned_missing_and_unverifiable`、`classify_gnupg_status_samples`、`classify_ssh_and_tool_samples`
- 删除 1 项，行为不再自动验证，见上文清单。

### git/tags.rs

原 7 项，保留 5 项，删除 2 项，现有用例 0 个。

- 并入 `tag_changes_require_the_expected_object`：`tag_create_push_and_delete_use_real_git`、`signed_tag_classifies_signing_failure_and_delete_remote_tag_respects_local_choice`、`remote_tag_state_reads_without_touching_generation`、`tag_range_counts_pages_and_checks_the_current_branch`
- 并入 `force_push_always_carries_a_matching_lease`：`remote_tags_use_the_peeled_commit_of_annotated_tags`
- 删除 2 项，行为不再自动验证，见上文清单。

### git/task.rs

原 18 项，保留 11 项，删除 7 项，现有用例 1 个。

- 并入 `task_review_covers_the_whole_range_without_writing`：`task_scope_keeps_local_commits_across_imports_and_filters_history`、`task_scope_resolves_overlapping_fast_forward_import_without_failing`、`task_review_merges_commits_staged_unstaged_and_untracked`、`task_review_separates_baseline_worktree_and_range_errors`、`load_task_diff_pages_untracked_and_binary`、`task_review_keeps_untracked_rebuild_of_deleted_path`、`task_reads_do_not_write_head_index_or_worktree`、`task_review_reports_unmerged_conflict_without_writing`
- 并入 `review_tokens_follow_content_and_reject_unsafe_paths`：`task_review_token_binds_range_and_path`、`task_review_token_refuses_truncated_content`、`task_review_token_does_not_confirm_symlinked_content`
- 删除 7 项，行为不再自动验证，见上文清单。

### git/text_cursor.rs

原 1 项，保留 0 项，删除 1 项，现有用例 0 个。
- 删除 1 项，行为不再自动验证，见上文清单。

### git/windows_entry.rs

原 4 项，保留 4 项，删除 0 项，现有用例 0 个。

- 并入 `edit_refuses_links_metadata_and_foreign_roots`：`late_reparse_target_does_not_redirect_the_edit`、`editing_preserves_the_file_acl_and_named_streams`、`publishing_through_the_bound_handle_preserves_a_late_target`、`bound_writes_preserve_targets_and_reject_nested_repositories`

### git/windows_trash.rs

原 4 项，保留 4 项，删除 0 项，现有用例 0 个。

- 并入 `platform_trash_keeps_the_opened_identity`：`windows_trash_rejects_metadata_nested_repos_and_reparse_points`、`windows_trash_pins_parents_and_rejects_replaced_targets`、`windows_trash_rechecks_directory_contents_and_refuses_permanent_delete`、`windows_trash_recycles_real_files_and_nonempty_directories`

### git/workspace.rs

原 4 项，保留 4 项，删除 0 项，现有用例 0 个。

- 并入 `ignore_files_stay_inside_the_repository_and_detect_conflicts`：`appending_keeps_existing_content_and_line_endings`、`targets_must_stay_inside_the_repository`、`ignore_rules_are_single_line_and_not_negations`、`status_lists_files_and_local_exclude_does_not_enter_the_commit`

### git/worktree.rs

原 7 项，保留 7 项，删除 0 项，现有用例 1 个。

- 并入 `worktree_creation_lock_and_removal_are_guarded`：`anchored_removal_does_not_follow_a_replacement_worktree`、`removes_clean_linked_worktree_and_keeps_branch`、`removal_can_also_delete_merged_local_and_remote_branches`、`locked_worktree_is_refused_even_with_force`、`worktree_lock_unlock_and_prune_preview_execute_on_real_git`、`removes_missing_linked_worktree_with_main_path_and_keeps_siblings_and_branch`、`refuses_missing_worktree_when_unregistered_or_locked`

### lib.rs

原 24 项，保留 19 项，删除 5 项，现有用例 2 个。

- 并入 `commands_permissions_and_arguments_match`：`cliora_review_entry_is_registered`、`host_sync_helper_entry_runs_before_tauri`、`windows_startup_leaves_installer_protocol_registration_alone`、`frontend_and_ipc_use_request_id_camel_case`、`change_request_switch_ipc_defaults_off_and_keeps_camel_case`、`change_request_commands_are_gated_and_use_camel_case_arguments`、`core_git_enhancement_ipc_and_controlled_file_io_work_without_fs_plugin`、`git_ux_enhancement_ipc_commands_preserve_camel_case_boundary`
- 并入 `cliora_returns_reflect_the_real_worktree`：`cliora_return_reads_the_real_worktree_state`、`duplicate_review_link_does_not_change_the_worktree_read_on_return`、`expired_review_root_never_falls_back_to_a_parent_repository`、`cliora_cherry_pick_success_records_real_source_commit`、`cliora_cherry_pick_all_skipped_records_no_commit`、`cliora_cherry_pick_pure_conflict_records_no_commit`、`cliora_cherry_pick_failure_records_no_commit`、`cliora_cherry_pick_partial_conflict_retains_created_commit`、`cliora_cherry_pick_continue_is_committed_not_merged`、`cliora_cherry_pick_skip_preserves_existing_result`、`cliora_cherry_pick_failure_preserves_existing_result`
- 删除 4 项，行为不再自动验证，见上文清单。
- 删除 `every_handler_command_is_allowed_by_acl`：`command_registration_is_identical_in_handler_manifest_and_capabilities` 要求三份清单全等。

### redact.rs

原 5 项，保留 5 项，删除 0 项，现有用例 1 个。

- 并入 `secrets_are_redacted_without_hiding_ordinary_text`：`redacts_url_userinfo_tokens_and_keys`、`config_text_masks_any_http_userinfo`、`redacts_basic_auth_headers`、`leaves_ordinary_paths_and_sentences`、`redacts_args_and_bounded_excerpts_safely`

### remote_ssh/artifact.rs

原 6 项，保留 6 项，删除 0 项，现有用例 0 个。

- 并入 `agent_installation_accepts_only_verified_artifacts`：`windows_amd64_selects_an_executable_and_its_digest_signature`、`macos_gzip_resources_provide_the_original_signed_binary`、`selects_the_artifact_for_the_probed_target_only`、`missing_target_fails_before_any_bytes_are_read`、`tampered_or_unsigned_artifacts_are_rejected`、`missing_manifest_is_reported_not_guessed`

### remote_ssh/config.rs

原 2 项，保留 2 项，删除 0 项，现有用例 0 个。

- 并入 `ssh_authentication_uses_only_the_configured_method`：`native_windows_ssh_defaults_are_frozen_as_absolute_trust_files`、`windows_program_data_token_rejects_paths_outside_the_default_pair`

### remote_ssh/live.rs

原 1 项，保留 0 项，删除 1 项，现有用例 0 个。
- 删除 `real_host_transport_path_opens_session_and_reads_history`：真机用例，与保留的 `real_v2_opens_native_and_cliora_task` 重叠，两者都需要手动运行。

### remote_ssh/password.rs

原 2 项，保留 2 项，删除 0 项，现有用例 0 个。

- 并入 `ssh_authentication_uses_only_the_configured_method`：`answers_only_prompts_naming_the_bound_host`、`secret_file_is_private_and_removed_with_the_directory`

### remote_ssh/tests.rs

原 11 项，保留 11 项，删除 0 项，现有用例 0 个。

- 并入 `agent_installation_accepts_only_verified_artifacts`：`disabled_switch_blocks_every_new_connection`、`missing_host_key_diagnostic_fails_closed`、`install_streams_the_signed_artifact_and_replaces_atomically`、`a_mismatched_upload_never_replaces_the_existing_agent`、`a_changed_ssh_peer_never_receives_the_installation_gate`、`probe_reports_effective_config_peer_identity_and_agent_state`
- 并入 `ssh_authentication_uses_only_the_configured_method`：`password_auth_needs_a_saved_secret_and_then_uses_askpass_only`、`key_auth_never_falls_back_to_interactive_prompts`、`trust_file_edits_change_the_peer_revision_but_renaming_does_not`、`frozen_config_adds_keepalive_only_when_the_user_did_not_set_it`、`fresh_and_legacy_state_read_ssh_as_disabled`

### remote_ssh/transport.rs

原 6 项，保留 6 项，删除 0 项，现有用例 2 个。

- 并入 `agent_installation_accepts_only_verified_artifacts`：`remote_commands_reject_anything_but_a_lowercase_digest`、`probe_is_read_only_and_never_creates_directories`、`parses_probe_fields_and_host_keys`、`missing_uname_output_is_not_guessed`、`windows_commands_fit_the_default_cmd_shell_and_validate_digest_arguments`
- 并入 `ssh_authentication_uses_only_the_configured_method`：`windows_default_shell_installs_exact_bytes_and_preserves_the_old_digest`

### remote_ssh/upload.rs

原 4 项，保留 4 项，删除 0 项，现有用例 0 个。

- 并入 `agent_installation_accepts_only_verified_artifacts`：`a_stalled_upload_drops_the_pipe_at_the_idle_deadline`、`a_missing_receipt_times_out_after_a_successful_send`、`a_closed_pipe_preserves_the_installers_diagnostic`、`slow_writes_outlast_the_idle_limit_and_close_stdin_for_the_receipt`

### remote_ssh_sync.rs

原 29 项，保留 28 项，删除 1 项，现有用例 2 个。

- 并入 `host_sync_writes_detect_conflicts_and_report_receipts`：`check_returns_the_password_equality_proof_without_the_secret`、`differing_configuration_is_applied_once_and_a_retry_writes_nothing_new`、`a_partial_save_keeps_the_old_password_and_reports_two_receipts`、`unreadable_password_never_counts_as_consistent`、`concurrent_local_edit_becomes_a_conflict_instead_of_being_overwritten`、`same_address_records_owned_by_another_shared_id_become_a_conflict`、`explicit_link_refuses_a_record_owned_by_another_shared_id`、`a_concurrent_local_edit_blocks_a_password_only_write`、`a_missing_confirmation_ticket_still_writes_the_config_and_reports_two_receipts`、`a_record_deleted_after_check_is_a_conflict_and_is_not_rebuilt`、`proof_matches_hmac_sha256_rfc4231_case_two`、`fingerprint_covers_config_but_not_enabled_or_revision`、`unreadable_secret_is_reported_as_unavailable_not_absent`、`consistent_host_writes_nothing_and_keeps_the_revision`、`only_the_differing_password_is_written_when_configuration_matches`、`unassociated_candidates_need_an_explicit_choice_and_linking_is_stable`、`first_time_association_creates_one_disabled_record_with_the_shared_id`
- 并入 `host_sync_tickets_are_single_use_and_confirmed`：`sessions_are_single_use_and_expire_without_reading_another_host`、`expired_session_file_is_removed_and_rejected`、`password_scope_without_a_ticket_returns_confirmation_required_and_no_secret`、`a_valid_ticket_is_consumed_once_and_then_refused`、`tickets_for_another_host_or_window_or_mode_are_refused`、`parameters_come_from_stdin_and_argv_parameters_are_rejected`、`password_scope_needs_a_ticket_even_when_the_session_is_fresh`、`confirm_requires_a_terminal_and_an_explicit_yes`、`a_v1_peer_is_refused_with_an_explicit_protocol_error`、`a_peer_with_stdin_args_gets_parameters_on_stdin`、`begin_assigns_a_stable_shared_host_id_and_writes_a_private_session`
- 删除 `version_declares_the_v2_wire_format`：原用例只查源码字符串。旧协议对端与命令行参数的拒绝由 `a_v1_peer_is_refused_with_an_explicit_protocol_error`、`parameters_come_from_stdin_and_argv_parameters_are_rejected` 验证。

### remote_worktree.rs

原 44 项，保留 41 项，删除 3 项，现有用例 4 个。

- 并入 `bridge_only_forwards_supported_operations`：`tag_pre_write_rejections_are_definitive`、`sync_credential_needs_the_agent_feature_and_notes_pass_through`、`bridged_calls_only_accept_the_whitelisted_git_ops`、`remote_management_ops_are_optional_bridge_capabilities`、`tag_config_ignore_and_backup_ops_are_optional_bridge_capabilities`、`tag_range_is_an_optional_bridge_read`、`force_push_ops_are_optional_bridge_capabilities`、`ssh_parity_ops_are_optional_bridge_capabilities`、`submodule_ops_are_optional_bridge_capabilities`、`reflog_ops_are_optional_bridge_capabilities`、`interactive_rebase_ops_are_optional_bridge_capabilities`、`bridged_fields_never_carry_programs_shells_directories_or_environment`、`v2_diff_pages_through_every_line_until_the_peer_says_done`、`core_git_enhancement_ops_are_optional_and_cancellable_where_needed`、`legacy_agent_missing_features_blocks_new_semantic_parameters`、`git_ux_enhancement_ops_are_optional_with_result_fields_and_definitive_codes`、`single_repo_ux_ops_and_feature_gates_degrade_cleanly_for_legacy_agents`、`diff_payload_says_whether_hunks_can_be_staged`
- 并入 `clone_and_push_recovery_never_repeat_the_write`：`clone_retries_after_rejected_start_but_not_after_lost_reply_or_failed_check`、`clone_check_marks_only_valid_failure_receipts_as_final`、`clone_check_only_accepts_original_account_and_fingerprint`、`provision_intent_survives_restart_until_its_verified_result_is_settled`、`replacing_a_provision_intent_requires_the_current_id_after_restart`、`a_resumed_push_retires_only_its_original_commit_intent`、`push_failure_is_confirmed_by_the_original_receipt`、`a_completed_push_with_failed_readback_reconciles_without_a_second_push`、`clone_check_has_one_consumer_per_account_and_fingerprint`
- 并入 `connecting_and_reconnecting_verify_the_peer`：`connector_errors_keep_authentication_and_trust_diagnostics`、`connector_hello_preserves_authentication_and_protocol_failures`、`cliora_v2_checks_capability_and_install_offer_before_writing`、`reconnect_stops_for_disabled_switch_or_host_without_connecting`、`reconnect_with_an_untrusted_host_key_is_final`、`reconnect_rebuilds_the_transport_and_checks_peer_and_worktree_identity`、`browse_opens_a_session_without_a_repository_and_reuses_install_confirmation`、`upload_delivers_eof_before_waiting_for_install_receipt`
- 并入 `pending_remote_writes_are_confirmed_by_receipts`：`an_unsent_oversized_commit_does_not_leave_an_uncertain_write`、`a_pending_write_blocks_a_second_provider_without_sending_another_write`、`only_exact_legacy_journals_apply_even_with_the_same_remote_path`、`a_bridged_write_completes_only_with_a_matching_receipt`、`an_op_the_remote_component_lacks_fails_without_leaving_a_pending_write`、`equivalent_status_replies_do_not_interrupt_a_receipt_check`
- 删除 3 项，行为不再自动验证，见上文清单。

### remote_worktree/live.rs

原 2 项，保留 2 项，删除 0 项，现有用例 1 个。

- 并入 `connecting_and_reconnecting_verify_the_peer`：`terminal_exit_and_close_win_over_stale_snapshots`
- 并入 `real_v2_opens_native_and_cliora_task`：`real_v2_opens_native_and_cliora_task`

### remote_worktree/review.rs

原 10 项，保留 10 项，删除 0 项，现有用例 1 个。

- 并入 `remote_review_sources_and_returns_are_bound`：`shared_remote_review_request_and_return_fixtures`、`parses_only_the_exact_remote_link_contract`、`sync_session_reference_is_optional_and_carries_no_secrets`、`replay_does_not_reopen_an_ended_source_or_accept_another_host`、`only_the_original_native_commit_receipt_can_be_returned`、`returned_outcomes_only_advance_and_merged_carries_the_recorded_commit`、`later_commit_supersedes_the_pending_merge_with_a_new_revision`、`a_stage_is_recorded_only_after_cliora_receives_the_result`、`a_new_host_sync_reference_is_not_a_source_change`、`a_normalized_windows_review_link_keeps_the_original_source_binding`

### remote_worktree_transport.rs

原 20 项，保留 20 项，删除 0 项，现有用例 2 个。

- 并入 `transport_frames_are_validated_and_bounded`：`eof_wakes_every_unanswered_request`、`cancelled_rpc_can_receive_a_late_response_on_the_same_session`、`malformed_or_oversized_frames_close_the_connection`、`caller_cannot_overwrite_request_identity_or_exceed_the_byte_limit`、`full_session_rejects_extra_work_and_close_wakes_callers`、`a_session_only_accepts_frames_of_its_own_protocol_version`、`v2_event_frames_are_collected_without_waking_or_breaking_the_session`、`cancelling_a_file_request_preserves_the_other_inflight_reply`、`larger_file_replies_are_opted_in_per_request`、`request_limit_follows_the_session_version`、`a_new_request_reaches_the_peer_before_the_old_reply`、`git_error_with_agent_generation_keeps_the_receipt_channel_open`、`auth_error_keeps_only_a_valid_http_auth_target`、`first_hello_waits_for_auth_error_after_the_writer_has_closed`、`connector_reports_auth_error_before_the_first_response`、`terminal_event_overflow_preserves_rpc_replies_and_signals_replay`、`event_frames_are_a_protocol_error_on_a_v1_session`
- 并入 `transport_processes_are_reaped`：`leader_exit_drains_a_complete_receipt_and_fails_other_pending_ids`、`closing_transport_also_stops_its_openssh_proxy`、`dropping_last_owner_reaps_the_process`

### security.rs

原 4 项，保留 3 项，删除 1 项，现有用例 0 个。

- 并入 `commands_permissions_and_arguments_match`：`capabilities_grant_only_explicit_terminal_ipc_not_a_generic_shell`、`entry_commands_are_relative_structured_and_delete_location_is_explicit`、`command_registration_is_identical_in_handler_manifest_and_capabilities`
- 删除 1 项，行为不再自动验证，见上文清单。

### state.rs

原 32 项，保留 18 项，删除 14 项，现有用例 2 个。

- 并入 `drafts_and_hosts_persist_without_secrets`：`drafts_are_per_repo_and_do_not_store_secrets`、`persisted_schema_has_no_secret_fields`、`recent_cap_and_forget_preserve_checkout_drafts`、`remote_ssh_targets_persist_without_any_secret_field`、`renaming_keeps_revision_but_connection_changes_advance_it`、`invalid_ssh_targets_are_rejected_without_writing`、`autolinks_persist_per_repo_and_reject_unsafe_rules`、`deleting_a_target_keeps_other_hosts_and_the_switch`
- 并入 `settings_survive_corruption_and_migration`：`change_requests_default_off_for_new_and_old_state`、`change_requests_disk_error_keeps_previous_value`、`corrupt_file_is_not_overwritten_and_temp_is_ignored`、`migrates_v1_with_exact_backup_without_losing_recent_or_drafts`、`unknown_state_version_is_preserved_and_cannot_be_overwritten`、`remote_ssh_defaults_off_for_new_and_old_state`、`change_requests_write_failure_keeps_previous_value`、`keybindings_validation_and_corrupt_file_protection`、`tag_sort_and_history_menu_mode_reject_writes_on_corrupt_state`、`experimental_workbench_corrupt_state_rejects_writes_and_keeps_default`
- 删除 14 项，行为不再自动验证，见上文清单。

### terminal.rs

原 16 项，保留 14 项，删除 2 项，现有用例 2 个。

- 并入 `terminal_sessions_stream_replay_and_exit`：`slow_event_delivery_applies_backpressure_until_flush`、`replay_is_bounded_and_preserves_utf8_across_wraps`、`real_pty_round_trips_input_output_and_exit_status`、`one_repository_holds_several_independent_sessions`、`writes_and_resize_fail_after_exit_but_output_is_retained`、`profile_resolution_prefers_request_then_setting_then_platform_default`、`session_count_per_repository_is_capped`、`different_repositories_keep_independent_sessions`、`startup_failure_leaves_no_active_session`
- 并入 `closing_terminals_stops_every_descendant`：`bulk_shutdown_shares_grace_period_for_resistant_shells`、`terminate_kills_the_shell_and_descendants`、`close_kills_resistant_descendants_even_when_shell_exits_first`、`close_repo_terminates_all_sessions_for_target_repo_and_drops_replay`、`repeated_close_releases_sessions_and_worker_references`
- 删除 2 项，行为不再自动验证，见上文清单。

### update.rs

原 4 项，保留 0 项，删除 4 项，现有用例 0 个。
- 删除 4 项，行为不再自动验证，见上文清单。

### watch.rs

原 11 项，保留 9 项，删除 2 项，现有用例 1 个。

- 并入 `watcher_reports_repository_changes_and_ignores_noise`：`git_internal_writes_are_noise`、`repository_state_changes_are_not_noise`、`only_remote_tracking_refs_and_their_reflogs_count_as_remote_refs`、`a_window_is_remote_refs_only_when_every_event_is`、`watcher_stays_quiet_for_object_writes_and_reports_ref_changes`、`rename_into_place_and_mixed_batches_still_refresh`、`events_without_paths_or_outside_the_root_are_not_noise`、`read_access_is_ignored_but_writes_are_not`、`rescan_events_always_refresh`
- 删除 2 项，行为不再自动验证，见上文清单。

### workspaces.rs

原 13 项，保留 11 项，删除 2 项，现有用例 2 个。

- 并入 `project_sources_detect_conflicts_and_never_overwrite`：`shared_contract_fixtures_and_absolute_paths_match_cliora`、`shared_host_token_is_atomic_locked_and_never_recreated_when_corrupt`、`stale_preview_same_revision_change_and_rollback_need_explicit_adoption`、`compare_and_swap_lock_and_atomic_source_edits`、`publish_never_overwrites_existing_source_and_projection_can_recover`、`live_memberships_reject_identity_conflicts_before_publication_and_removal_retires_claims`、`preview_digest_attach_is_idempotent_and_refresh_retains_error_snapshot`
- 并入 `project_removal_and_links_keep_repositories_untouched`：`thirty_five_real_repositories_keep_members_and_isolate_selected_git_writes`、`delete_removes_only_target_workspace_and_preserves_manifest_repo_and_drafts`、`workspace_preview_link_validates_required_fields_never_auto_adopts_and_builds_cliora_url`、`posix_literal_backslash_and_nested_paths_are_distinct_real_repositories`
- 删除 2 项，行为不再自动验证，见上文清单。
