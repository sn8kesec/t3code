/**
 * The data each convertible history holds: every application table, with the columns copied into the
 * same-named candidate table. A candidate column or table that is not listed starts empty.
 * `SchemaConverter.test.ts` checks these against the recorded manifests.
 */

/** Tables the two histories share. */
const SHARED = {
  agent_feedback:
    "id thread_id run_id created_at kind subject expected actual workaround user_requested trace source sent",
  auth_connect_devices: "proof_key_thumbprint client_json approved_at",
  auth_pairing_links:
    "id credential method scopes subject label created_at expires_at consumed_at revoked_at proof_key_thumbprint requires_connect_approval requested_client_json connect_denied",
  auth_sessions:
    "session_id subject scopes method client_label client_ip_address client_user_agent client_device_type client_os client_browser issued_at expires_at last_connected_at revoked_at client_surface client_app_version proof_key_thumbprint",
  chief_inbox_designation: "singleton thread_id",
  chief_inbox_entries: "id chief_thread_id sender_thread_id sender_title posted_at text read_at_ms",
  issue_tracker_accounts: "tracker account_id created_at",
  issue_tracker_bindings: "project_id tracker scope updated_at additional_scopes account_id",
  layout_command_approvals: "project_id kind command_hash approved_at",
  mcp_app_model_context: "thread_id item_id server tool text updated_at",
  orchestration_command_receipts:
    "command_id aggregate_kind aggregate_id accepted_at result_sequence status error command_type",
  orchestration_events:
    "sequence event_id aggregate_kind stream_id stream_version event_type occurred_at command_id causation_event_id correlation_id actor_kind payload_json metadata_json application_event_version",
  orchestration_v2_command_receipts:
    "command_id thread_id command_type accepted_at result_sequence status error",
  orchestration_v2_effect_outbox:
    "effect_id command_id thread_id effect_type payload_json status attempt_count available_at lease_owner lease_expires_at created_at updated_at completed_at last_error",
  orchestration_v2_events:
    "sequence event_id command_id thread_id run_id node_id provider raw_event_id event_type occurred_at payload_json driver provider_instance_id",
  orchestration_v2_legacy_imports:
    "thread_id source_updated_at shell_imported_at transcript_imported_at imported_message_count last_error",
  orchestration_v2_projection_checkpoint_scopes:
    "scope_id thread_id run_id node_id parent_scope_id provider_thread_id kind ordinal_within_parent advances_app_run_count created_at payload_json",
  orchestration_v2_projection_checkpoints:
    "checkpoint_id thread_id scope_id run_id node_id parent_checkpoint_id ordinal_within_scope app_run_ordinal status captured_at payload_json",
  orchestration_v2_projection_context_handoffs:
    "context_handoff_id thread_id target_run_id to_provider_thread_id strategy status updated_at payload_json",
  orchestration_v2_projection_context_transfers:
    "context_transfer_id source_thread_id target_thread_id target_run_id type status source_provider target_provider updated_at payload_json source_provider_instance_id target_provider_instance_id",
  orchestration_v2_projection_messages:
    "message_id thread_id run_id node_id role streaming created_at updated_at payload_json search_text",
  orchestration_v2_projection_metadata: "projection_name schema_version last_sequence updated_at",
  orchestration_v2_projection_nodes:
    "node_id thread_id run_id parent_node_id root_node_id kind status provider_thread_id provider_turn_id runtime_request_id checkpoint_scope_id started_at completed_at payload_json",
  orchestration_v2_projection_plans: "plan_id thread_id run_id node_id kind status payload_json",
  orchestration_v2_projection_provider_session_bindings: "provider_session_id thread_id",
  orchestration_v2_projection_provider_sessions:
    "provider_session_id thread_id provider status model updated_at payload_json driver provider_instance_id",
  orchestration_v2_projection_provider_threads:
    "provider_thread_id thread_id owner_node_id provider provider_session_id status first_run_ordinal last_run_ordinal updated_at payload_json driver provider_instance_id",
  orchestration_v2_projection_provider_turns:
    "provider_turn_id thread_id provider_thread_id node_id run_attempt_id ordinal status started_at completed_at payload_json",
  orchestration_v2_projection_run_attempts:
    "attempt_id thread_id run_id attempt_ordinal root_node_id provider provider_thread_id provider_turn_id status payload_json provider_instance_id",
  orchestration_v2_projection_runs:
    "run_id thread_id ordinal provider provider_thread_id status requested_at completed_at payload_json provider_instance_id",
  orchestration_v2_projection_runtime_requests:
    "runtime_request_id thread_id node_id provider_turn_id kind status created_at resolved_at payload_json",
  orchestration_v2_projection_subagents:
    "subagent_id thread_id run_id parent_node_id provider provider_thread_id child_thread_id origin status started_at completed_at updated_at payload_json driver provider_instance_id completion_delivery_state",
  orchestration_v2_projection_thread_item_counts: "thread_id item_count",
  orchestration_v2_projection_threads:
    "thread_id project_id title default_provider runtime_mode interaction_mode active_provider_thread_id created_at updated_at archived_at deleted_at payload_json provider_instance_id fork_run_ids_json",
  orchestration_v2_projection_turn_item_counts: "thread_id run_key item_count",
  orchestration_v2_projection_turn_items:
    "turn_item_id thread_id run_id node_id provider_thread_id provider_turn_id parent_item_id ordinal type status updated_at payload_json inline_work_output",
  orchestration_v2_thread_launch_workflows:
    "command_id thread_id project_id status title worktree_path branch setup_committed thread_committed message_committed last_error created_at updated_at",
  orchestration_v2_turn_item_positions: "thread_id turn_item_id ordinal",
  peer_environment_links:
    "environment_id secret_name label urls_json access linked_at expires_at last_reached_at last_error fenced",
  project_lead_adoption_backups:
    "project_id revision previous_state previous_thread_id candidate_thread_id candidate_title",
  project_lead_workers: "position project_id thread_id launched_by_thread_id",
  project_leads: "project_id lead_thread_id state revision",
  projection_projects:
    "project_id title workspace_root scripts_json created_at updated_at deleted_at default_model_selection_json default_thread_env_mode favicon_path auto_pull project_icon_json pinned_at archived_at has_custom_title tracked_folders_json",
  projection_thread_messages:
    "message_id thread_id turn_id role text is_streaming created_at updated_at attachments_json context_json",
  projection_thread_pull_requests:
    "thread_id host repository number url source linked_at snapshot_json stack_json",
  projection_thread_sessions:
    "thread_id status provider_name provider_session_id provider_thread_id active_turn_id last_error updated_at runtime_mode provider_instance_id",
  projection_threads:
    "thread_id project_id title branch worktree_path latest_turn_id created_at updated_at deleted_at runtime_mode interaction_mode model_selection_json archived_at latest_user_message_at pending_approval_count pending_user_input_count has_actionable_proposed_plan settled_override settled_at snoozed_until snoozed_at title_regeneration_request_id title_regeneration_started_at pinned_at pin_order_key linked_pull_request_json unsettled_at branch_pull_request_json active_order_key title_state_json auto_settle_disabled_at",
  provider_session_runtime:
    "thread_id provider_name adapter_key runtime_mode status last_seen_at resume_cursor_json runtime_payload_json provider_instance_id",
  pull_request_files_viewed: "provider host repository number viewer path revision viewed_at",
  pull_request_review_guides: "host repository number guide_json",
  scheduled_task_webhook_deliveries:
    "delivery_id task_id received_at method query headers_json body body_bytes body_truncated outcome signature_verified missing_fields_json rendered_prompt error",
  scheduled_task_webhook_pending:
    "delivery_id task_id coalesce_key due_at state task_json request_json delivery_ids_json",
  scheduled_task_webhook_relay_deliveries: "relay_delivery_id task_id seen_at",
  scheduled_task_webhook_replay_keys: "task_id replay_key delivery_id expires_at",
  scheduled_tasks:
    "task_id title prompt enabled schedule_json project_id thread_id workspace_strategy_json model_selection_json runtime_mode interaction_mode created_by creation_source created_at updated_at next_run_at last_run_at last_run_status last_run_error run_count webhook_token webhook_secret last_run_webhook_delivery_id thread_mode",
  task_folders:
    "root real_root project_id project_root anchor project_path project_is_worktree repositories_json created_at",
  workflow_hooks: "hook_id token",
  workflow_mail: "signal_id address value_json expires_at sender_json",
  workflow_marks: "run_id name count",
  workflow_pool_places: "seq pool size run_id name state",
  workflow_run_references:
    "run_id kind key address_json title url state steps_json origin noted_at",
  workflow_runs:
    "run_id workflow version engine_tag idempotency_key title status detail result_json pauses started_at updated_at ended_at input_json parent_run_id parent_wait held engine_pruned_at tags_json subject_kind subject_key subject_url subject_json",
  workflow_signals: "signal_id kept_until",
  workflow_steps:
    "run_id name kind status attempts detail thread_id started_at ended_at environment_id result_json said turn_id",
  workflow_store: "key value_json updated_at",
  workflow_triggers: "trigger_id next_at",
  workflow_waits:
    "run_id name workflow token key schema_json request_json deadline opened_at signalled_at watch_json woke_json",
};

/** main's 123, ProjectAssociations. */
const MAIN_123_ONLY = {
  project_association_requests:
    "request_id home_environment_id home_project_id member_environment_id member_project_id side state former_lead_thread_id",
};

/** The .22 and .23 Chief tables, which the candidate numbers 124 to 127. */
const OLD_CHIEF_ONLY = {
  chief_coordination_enrollments: "project_id enabled questions_enabled",
  chief_coordination_interventions:
    "environment_id intervention_id reservation_json expires_at_ms state accepted_at_ms",
  chief_coordination_outbox:
    "origin_environment_id request_id destination_environment_id destination_key kind payload_json created_at_ms available_at_ms attempts delivered_at_ms cancelled_at_ms",
  chief_coordination_questions:
    "origin_environment_id request_id project_id origin_thread_id lead_thread_id chief_thread_id question_json created_at_ms decision_json acknowledged_at_ms dismissed_at_ms",
  chief_coordination_unrouted_requests: "request_id",
};

export const CONVERTIBLE_TABLES = {
  "main-123": { ...SHARED, ...MAIN_123_ONLY },
  "old-chief-126": { ...SHARED, ...OLD_CHIEF_ONLY },
} as const satisfies Record<string, Record<string, string>>;

export type ConvertibleVariant = keyof typeof CONVERTIBLE_TABLES;

/** The message search index, contentless FTS5 over the messages table, is rebuilt instead. */
export const REBUILT_TABLES = [
  "orchestration_v2_message_search",
  "orchestration_v2_message_search_config",
  "orchestration_v2_message_search_data",
  "orchestration_v2_message_search_docsize",
  "orchestration_v2_message_search_idx",
] as const;
