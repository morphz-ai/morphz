-- Proposed Platform migration v1. Run in platform.sqlite (SQLite, FK ON)
-- or in the dedicated platform schema with a platform-only role (PostgreSQL).
-- IDs and timestamps are supplied by the application. No app body or file bytes.

CREATE TABLE tenants (
  tenant_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

-- One transactionally advanced invalidation token per tenant. Clients use it
-- to avoid re-reading the entire authorized navigation catalog on every
-- Runtime status poll. It contains no object body or membership grant.
-- Navigation lists have independent transactionally advanced revisions.
-- A content revision must not invalidate the complete project/conversation/task
-- lists. access_revision invalidates every protected Client projection.
CREATE TABLE navigation_heads (
  tenant_id TEXT PRIMARY KEY,
  revision BIGINT NOT NULL CHECK (revision >= 0),
  projects_revision BIGINT NOT NULL DEFAULT 0 CHECK (projects_revision >= 0),
  conversations_revision BIGINT NOT NULL DEFAULT 0 CHECK (conversations_revision >= 0),
  tasks_revision BIGINT NOT NULL DEFAULT 0 CHECK (tasks_revision >= 0),
  access_revision BIGINT NOT NULL DEFAULT 0 CHECK (access_revision >= 0),
  channels_revision BIGINT NOT NULL DEFAULT 0 CHECK (channels_revision >= 0),
  content_revision BIGINT NOT NULL DEFAULT 0 CHECK (content_revision >= 0),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);

CREATE TABLE projects (
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('project','desk','inbox','dialogue')),
  owner_principal_id TEXT,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 180),
  description TEXT CHECK (description IS NULL OR length(description) BETWEEN 1 AND 500),
  instructions TEXT CHECK (instructions IS NULL OR length(instructions) BETWEEN 1 AND 12000),
  context_mode TEXT NOT NULL DEFAULT 'shared' CHECK (context_mode IN ('shared', 'isolated')),
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  deleted_at TEXT,
  PRIMARY KEY (tenant_id, project_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id),
  CHECK (kind = 'project' OR owner_principal_id IS NOT NULL)
);
CREATE INDEX projects_by_owner ON projects(tenant_id, owner_principal_id, kind);
CREATE UNIQUE INDEX one_personal_space_per_kind ON projects(tenant_id, owner_principal_id, kind)
  WHERE kind IN ('desk','inbox','dialogue');

CREATE TABLE project_members (
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  -- Old memberships have no join timestamp; NULL means unknown, not created_at.
  joined_at TEXT,
  PRIMARY KEY (tenant_id, project_id, principal_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
);
CREATE INDEX project_members_by_principal ON project_members(tenant_id, principal_id, project_id);

-- Published, project-visible projection of a committed Runtime public Context
-- frame. The frame remains Runtime authority; these immutable versions are
-- neither Cognitive App originals nor entries in the content catalog.
CREATE TABLE project_understanding_versions (
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0),
  frame_id TEXT NOT NULL CHECK (length(frame_id) BETWEEN 1 AND 200),
  frame_revision BIGINT NOT NULL CHECK (frame_revision > 0),
  mind_version BIGINT NOT NULL CHECK (mind_version > 0),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 30000),
  sources_json TEXT NOT NULL CHECK (length(sources_json) BETWEEN 2 AND 40000),
  published_by_principal_id TEXT NOT NULL,
  published_by_actant_id TEXT NOT NULL,
  published_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, revision),
  UNIQUE (tenant_id, project_id, frame_id, frame_revision),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
);

-- Team authentication belongs to the Platform authority, not to one Host's
-- transport cache. Hosts must present the same operator configuration digest;
-- a divergent Host fails closed until its configuration is reloaded.
CREATE TABLE team_identity_config (
  tenant_id TEXT PRIMARY KEY,
  config_sha256 TEXT NOT NULL CHECK (length(config_sha256) = 64),
  revision BIGINT NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE TABLE team_login_sessions (
  tenant_id TEXT NOT NULL,
  session_hash TEXT NOT NULL CHECK (length(session_hash) = 64),
  csrf TEXT NOT NULL CHECK (length(csrf) = 64),
  principal_id TEXT NOT NULL,
  actant_id TEXT NOT NULL,
  credential_hash TEXT NOT NULL CHECK (length(credential_hash) = 64),
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, session_hash),
  FOREIGN KEY (tenant_id) REFERENCES team_identity_config(tenant_id)
);
CREATE INDEX team_login_sessions_by_expiry
  ON team_login_sessions(tenant_id, expires_at);

-- A durable admission fence exists only while a project retirement is being
-- checked against Runtime. It is not the archived/deleted state, and a failed
-- check removes it without changing the project's revision or visibility.
CREATE TABLE project_retirements (
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  target_state TEXT NOT NULL CHECK (target_state IN ('archived','deleted')),
  expected_revision BIGINT NOT NULL CHECK (expected_revision > 0),
  begun_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id),
  UNIQUE (tenant_id, command_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
);

-- A user's notification choice and acknowledgements follow that identity
-- across Clients. Notification candidates remain derived from authorized
-- tasks; no task body or Client-local presentation state is copied here.
CREATE TABLE notification_preferences (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('all','off')),
  revision BIGINT NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, principal_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);

CREATE TABLE notification_reads (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  notification_id TEXT NOT NULL CHECK (length(notification_id) = 64),
  read_order BIGINT NOT NULL CHECK (read_order > 0),
  PRIMARY KEY (tenant_id, principal_id, notification_id),
  UNIQUE (tenant_id, principal_id, read_order),
  FOREIGN KEY (tenant_id, principal_id)
    REFERENCES notification_preferences(tenant_id, principal_id)
);
CREATE INDEX notification_reads_by_order
  ON notification_reads(tenant_id, principal_id, read_order);

-- BEGIN profile-avatar-v1
-- Presentation bytes only. Names, personality and private address are Runtime
-- ROM authority. Subject IDs are authenticated Human Principals or the actual
-- trusted Runtime Agent ID, never a Client-supplied owner.
CREATE TABLE profile_avatar_heads (
  tenant_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('human','agent')),
  subject_id TEXT NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 512),
  revision BIGINT NOT NULL CHECK (revision > 0),
  PRIMARY KEY (tenant_id, subject_kind, subject_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE TABLE profile_avatar_versions (
  tenant_id TEXT NOT NULL, subject_kind TEXT NOT NULL, subject_id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0),
  original_store_id TEXT, original_artifact_id TEXT, original_revision BIGINT,
  original_sha256 TEXT, original_byte_length BIGINT, original_mime TEXT,
  poster_store_id TEXT, poster_artifact_id TEXT, poster_revision BIGINT,
  poster_sha256 TEXT, poster_byte_length BIGINT, poster_mime TEXT,
  width BIGINT, height BIGINT, frames BIGINT, duration_ms BIGINT,
  changed_by_principal_id TEXT NOT NULL, changed_by_actant_id TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, subject_kind, subject_id, revision),
  FOREIGN KEY (tenant_id, subject_kind, subject_id)
    REFERENCES profile_avatar_heads(tenant_id, subject_kind, subject_id),
  CHECK (
    (original_store_id IS NULL AND original_artifact_id IS NULL AND original_revision IS NULL
      AND original_sha256 IS NULL AND original_byte_length IS NULL AND original_mime IS NULL
      AND poster_store_id IS NULL AND poster_artifact_id IS NULL AND poster_revision IS NULL
      AND poster_sha256 IS NULL AND poster_byte_length IS NULL AND poster_mime IS NULL
      AND width IS NULL AND height IS NULL AND frames IS NULL AND duration_ms IS NULL)
    OR
    (original_store_id IS NOT NULL AND original_artifact_id IS NOT NULL
      AND original_revision IS NOT NULL AND original_sha256 IS NOT NULL
      AND original_byte_length IS NOT NULL AND original_mime IS NOT NULL
      AND original_revision > 0 AND length(original_sha256)=64
      AND original_byte_length BETWEEN 1 AND 4194304
      AND original_mime IN ('image/png','image/jpeg','image/gif','image/webp')
      AND poster_store_id IS NOT NULL AND poster_artifact_id IS NOT NULL
      AND poster_revision IS NOT NULL AND poster_sha256 IS NOT NULL
      AND poster_byte_length IS NOT NULL AND poster_mime IS NOT NULL
      AND poster_revision > 0 AND length(poster_sha256)=64
      AND poster_byte_length BETWEEN 1 AND 4194304 AND poster_mime='image/png'
      AND width IS NOT NULL AND height IS NOT NULL AND frames IS NOT NULL AND duration_ms IS NOT NULL
      AND width BETWEEN 1 AND 2048 AND height BETWEEN 1 AND 2048
      AND frames BETWEEN 1 AND 120 AND duration_ms BETWEEN 0 AND 30000)
  )
);
-- END profile-avatar-v1

-- A conversation is a project-scoped navigation/organization record. Runtime
-- alone owns the Session, messages and execution. The default conversation
-- deliberately retains its project's ID for existing input routes.
CREATE TABLE conversations (
  tenant_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('default','named')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 180),
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  PRIMARY KEY (tenant_id, conversation_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id),
  CHECK ((kind = 'default' AND conversation_id = project_id AND archived_at IS NULL)
      OR (kind = 'named' AND conversation_id <> project_id))
);
CREATE INDEX conversations_by_project ON conversations(tenant_id, project_id, archived_at, updated_at DESC, conversation_id);

CREATE TABLE task_order_heads (
  -- One semantic priority order spans the tenant's projects. A project is a
  -- filtered view of that order, not a second conflicting ordering authority.
  tenant_id TEXT PRIMARY KEY,
  revision BIGINT NOT NULL CHECK (revision >= 0),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);

CREATE TABLE tasks (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 180),
  description TEXT NOT NULL DEFAULT '',
  assignee_id TEXT,
  assignment TEXT NOT NULL DEFAULT 'proposed' CHECK (assignment IN ('proposed','accepted','declined')),
  execution TEXT NOT NULL CHECK (execution IN ('planned','active','waiting','completed','cancelled')),
  delivery TEXT NOT NULL DEFAULT 'none' CHECK (delivery IN ('none','ready','accepted')),
  due_date TEXT,
  scheduled_for TEXT,
  snooze_until TEXT,
  order_rank BIGINT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_by_principal_id TEXT NOT NULL,
  created_by_actant_id TEXT NOT NULL,
  origin_conversation_id TEXT,
  origin_project_id TEXT,
  origin_thread_id TEXT,
  source_body TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (tenant_id, task_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
);
CREATE INDEX tasks_by_project_order ON tasks(tenant_id, project_id, deleted_at, order_rank, task_id);
CREATE INDEX tasks_by_assignee ON tasks(tenant_id, assignee_id, execution, task_id);

-- Task history is an immutable Platform aggregate, not a content catalog
-- object. The current tasks row is a query projection of its head version;
-- ordering lives outside the version so reordering cannot start execution.
CREATE TABLE task_versions (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0),
  -- Older versions may predate per-version project provenance.
  project_id TEXT,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 180),
  description TEXT NOT NULL,
  assignee_id TEXT,
  model_id TEXT,
  reasoning_effort TEXT,
  legacy_priority TEXT NOT NULL CHECK (legacy_priority IN ('low','normal','high')),
  due_date TEXT,
  scheduled_for TEXT,
  snooze_until TEXT,
  assignment TEXT NOT NULL CHECK (assignment IN ('proposed','accepted','declined')),
  execution TEXT NOT NULL CHECK (execution IN ('planned','active','waiting','completed','cancelled')),
  delivery TEXT NOT NULL CHECK (delivery IN ('none','ready','accepted')),
  run_requested BIGINT NOT NULL CHECK (run_requested >= 0),
  not_before TEXT,
  every_seconds BIGINT CHECK (every_seconds IS NULL OR every_seconds BETWEEN 60 AND 31536000),
  author_principal_id TEXT NOT NULL,
  author_actant_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, task_id, revision),
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks(tenant_id, task_id)
);
CREATE INDEX task_versions_by_task ON task_versions(tenant_id, task_id, revision DESC);

CREATE TABLE task_version_refs (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  revision BIGINT NOT NULL,
  ref_kind TEXT NOT NULL CHECK (ref_kind IN ('result','dependency','watch_source')),
  ordinal BIGINT NOT NULL CHECK (ordinal >= 0),
  ref_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, task_id, revision, ref_kind, ordinal),
  FOREIGN KEY (tenant_id, task_id, revision) REFERENCES task_versions(tenant_id, task_id, revision)
);

CREATE TABLE task_responses (
  tenant_id TEXT NOT NULL,
  response_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  task_revision BIGINT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'result' CHECK (kind IN ('result','comment','decline_redirect','review_accept','review_reject','agent_update')),
  body TEXT NOT NULL,
  author_principal_id TEXT NOT NULL,
  author_actant_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, response_id),
  FOREIGN KEY (tenant_id, task_id, task_revision)
    REFERENCES task_versions(tenant_id, task_id, revision)
);
CREATE INDEX task_responses_by_task ON task_responses(tenant_id, task_id, created_at, response_id);

-- Platform owns the durable association between a task version and a Runtime
-- execution. Runtime remains the sole authority for Schedule/Thread lifecycle;
-- observed_* columns are a last-known projection, never an execution permit.
-- The immutable request fields permit exact idempotent recovery after a lost
-- acknowledgement without reconstructing intent from a later task version.
CREATE TABLE task_run_links (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  run_number BIGINT NOT NULL CHECK (run_number > 0),
  task_revision BIGINT NOT NULL CHECK (task_revision > 0),
  sequence BIGINT NOT NULL CHECK (sequence > 0),
  runtime_session_id TEXT NOT NULL,
  runtime_schedule_id TEXT NOT NULL,
  runtime_thread_id TEXT NOT NULL,
  request_intent TEXT NOT NULL,
  request_model_alias TEXT,
  request_reasoning_effort TEXT,
  request_not_before TEXT NOT NULL,
  request_interval_seconds BIGINT CHECK (request_interval_seconds IS NULL OR request_interval_seconds > 0),
  observed_schedule_revision BIGINT NOT NULL CHECK (observed_schedule_revision > 0),
  observed_schedule_status TEXT NOT NULL CHECK (observed_schedule_status IN ('queued','paused','dispatched','completed','cancelled')),
  observed_schedule_not_before TEXT,
  observed_schedule_interval_seconds BIGINT CHECK (observed_schedule_interval_seconds IS NULL OR observed_schedule_interval_seconds > 0),
  observed_thread_status TEXT CHECK (observed_thread_status IN ('open','completed','failed','cancelled')),
  source_signature TEXT NOT NULL,
  bridge_paused BIGINT NOT NULL CHECK (bridge_paused IN (0,1)),
  bridge_source_stopped BIGINT NOT NULL CHECK (bridge_source_stopped IN (0,1)),
  bridge_stop_requested BIGINT NOT NULL CHECK (bridge_stop_requested IN (0,1)),
  bridge_control_revision BIGINT NOT NULL CHECK (bridge_control_revision > 0),
  bridge_control_pending TEXT CHECK (bridge_control_pending IN ('pause','resume','cancel')),
  bridge_error TEXT NOT NULL,
  PRIMARY KEY (tenant_id, task_id, run_number),
  UNIQUE (tenant_id, sequence),
  UNIQUE (tenant_id, runtime_schedule_id),
  UNIQUE (tenant_id, runtime_thread_id),
  FOREIGN KEY (tenant_id, task_id, task_revision)
    REFERENCES task_versions(tenant_id, task_id, revision)
);
CREATE INDEX task_run_links_by_task ON task_run_links(tenant_id, task_id, run_number DESC);

-- Ordered references are part of the admitted request or source-watch
-- bridge, not foreign keys into Runtime's independent database.
CREATE TABLE task_run_dependencies (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  run_number BIGINT NOT NULL,
  ordinal BIGINT NOT NULL CHECK (ordinal >= 0),
  runtime_thread_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, task_id, run_number, ordinal),
  FOREIGN KEY (tenant_id, task_id, run_number)
    REFERENCES task_run_links(tenant_id, task_id, run_number)
);
CREATE TABLE task_run_watch_sources (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  run_number BIGINT NOT NULL,
  ordinal BIGINT NOT NULL CHECK (ordinal >= 0),
  source_object_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, task_id, run_number, ordinal),
  FOREIGN KEY (tenant_id, task_id, run_number)
    REFERENCES task_run_links(tenant_id, task_id, run_number)
);
CREATE TABLE task_run_source_events (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  run_number BIGINT NOT NULL,
  ordinal BIGINT NOT NULL CHECK (ordinal >= 0),
  command_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, task_id, run_number, ordinal),
  FOREIGN KEY (tenant_id, task_id, run_number)
    REFERENCES task_run_links(tenant_id, task_id, run_number)
);

-- An admission error can exist before any Runtime Schedule was accepted.
CREATE TABLE task_execution_issues (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  message TEXT NOT NULL,
  PRIMARY KEY (tenant_id, task_id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES tasks(tenant_id, task_id)
);

CREATE TABLE app_installations (
  tenant_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','disabled','unavailable')),
  installed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, app_id),
  UNIQUE (tenant_id, installation_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);

-- Installation of executable UI code is Platform state, not an App's private
-- professional data. The immutable package body is held by a configured
-- object Store; this relation contains only a bounded header and exact ref.
CREATE TABLE app_ui_packages (
  tenant_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  package_version TEXT NOT NULL,
  installed_by_principal_id TEXT NOT NULL,
  manifest_header TEXT NOT NULL CHECK (length(manifest_header) BETWEEN 2 AND 200000),
  store_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_revision BIGINT NOT NULL CHECK (artifact_revision > 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  byte_length BIGINT NOT NULL CHECK (byte_length BETWEEN 1 AND 4000000),
  installed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, app_id, package_version),
  UNIQUE (tenant_id, store_id, artifact_id, artifact_revision),
  FOREIGN KEY (tenant_id, app_id) REFERENCES app_installations(tenant_id, app_id)
);
CREATE INDEX app_ui_packages_by_installer
  ON app_ui_packages(tenant_id, installed_by_principal_id, installed_at DESC, app_id);

-- An app type may have multiple independent data authorities: one SaaS
-- connection and/or several Node-routed instances. Routing never declares
-- where an App keeps its professional data. route_ref may change.
CREATE TABLE app_instances (
  tenant_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  route_kind TEXT NOT NULL CHECK (route_kind IN ('service','node')),
  node_id TEXT,
  route_ref TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0),
  state TEXT NOT NULL CHECK (state IN ('active','unavailable','disabled')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, instance_id),
  UNIQUE (tenant_id, app_id, instance_id),
  FOREIGN KEY (tenant_id, app_id) REFERENCES app_installations(tenant_id, app_id),
  CHECK ((route_kind = 'node' AND node_id IS NOT NULL)
      OR (route_kind = 'service' AND node_id IS NULL))
);
CREATE INDEX app_instances_by_node ON app_instances(tenant_id, node_id, state, instance_id);

-- A personal, project-scoped UI window is not an App service instance.
-- It contains only bounded presentation state; App originals and Runtime
-- execution never move into this relation. The active tab stays on the Client.
CREATE TABLE app_view_instances (
  tenant_id TEXT NOT NULL,
  view_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  package_version TEXT NOT NULL,
  state_json TEXT NOT NULL CHECK (length(state_json) BETWEEN 2 AND 65536),
  revision BIGINT NOT NULL CHECK (revision > 0),
  status TEXT NOT NULL CHECK (status IN ('open','closed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, view_id),
  UNIQUE (tenant_id, owner_principal_id, project_id, app_id, package_version),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
);
CREATE INDEX app_view_instances_by_owner
  ON app_view_instances(tenant_id, owner_principal_id, status, created_at, view_id);

-- One catalog row points to one app-owned original. The observed version is
-- a projection; only the app can certify an exact version or edit its body.
CREATE TABLE content_entries (
  tenant_id TEXT NOT NULL,
  content_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  app_object_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 180),
  observed_version_ref TEXT,
  observed_at TEXT,
  availability TEXT NOT NULL CHECK (availability IN ('available','unverified','unavailable','deleted')),
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  deleted_at TEXT,
  pinned_at TEXT,
  starred_at TEXT,
  author_kind TEXT NOT NULL DEFAULT 'human' CHECK (author_kind IN ('human','agent','imported')),
  source_task_id TEXT,
  preview_excerpt TEXT CHECK (preview_excerpt IS NULL OR length(preview_excerpt) <= 240),
  byte_length BIGINT NOT NULL DEFAULT 0 CHECK (byte_length >= 0),
  source_app_id TEXT,
  PRIMARY KEY (tenant_id, content_id),
  UNIQUE (tenant_id, instance_id, app_object_id),
  FOREIGN KEY (tenant_id, app_id, instance_id) REFERENCES app_instances(tenant_id, app_id, instance_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
);
CREATE INDEX content_by_project ON content_entries(tenant_id, project_id, deleted_at, updated_at DESC, content_id);
CREATE INDEX content_by_app ON content_entries(tenant_id, app_id, updated_at DESC, content_id);
CREATE INDEX content_by_app_object ON content_entries(tenant_id, app_id, app_object_id, deleted_at, content_id);

-- A work relation can connect a task to a catalog original (for example,
-- task produces document), two tasks, or two originals. Exactly one typed ID
-- is present at each end, retaining ordinary foreign keys on both backends.
CREATE TABLE work_relations (
  tenant_id TEXT NOT NULL,
  relation_id TEXT NOT NULL,
  source_task_id TEXT,
  source_content_id TEXT,
  source_version_ref TEXT,
  target_task_id TEXT,
  target_content_id TEXT,
  target_version_ref TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('references','supports','contradicts','extends','derives_from','uses','produces')),
  reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 500),
  created_by_principal_id TEXT NOT NULL,
  created_by_actant_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, relation_id),
  FOREIGN KEY (tenant_id, source_task_id) REFERENCES tasks(tenant_id, task_id),
  FOREIGN KEY (tenant_id, source_content_id) REFERENCES content_entries(tenant_id, content_id),
  FOREIGN KEY (tenant_id, target_task_id) REFERENCES tasks(tenant_id, task_id),
  FOREIGN KEY (tenant_id, target_content_id) REFERENCES content_entries(tenant_id, content_id),
  CHECK ((source_task_id IS NOT NULL AND source_content_id IS NULL)
      OR (source_task_id IS NULL AND source_content_id IS NOT NULL)),
  CHECK ((target_task_id IS NOT NULL AND target_content_id IS NULL)
      OR (target_task_id IS NULL AND target_content_id IS NOT NULL))
);
CREATE INDEX relations_by_source_task ON work_relations(tenant_id, source_task_id, relation_id);
CREATE INDEX relations_by_source_content ON work_relations(tenant_id, source_content_id, relation_id);
CREATE INDEX relations_by_target_task ON work_relations(tenant_id, target_task_id, relation_id);
CREATE INDEX relations_by_target_content ON work_relations(tenant_id, target_content_id, relation_id);

CREATE TABLE command_receipts (
  tenant_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  actor_principal_id TEXT NOT NULL,
  actor_actant_id TEXT NOT NULL,
  runtime_input_id TEXT,
  operation TEXT NOT NULL,
  result_ref TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, command_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE INDEX receipts_by_input ON command_receipts(tenant_id, runtime_input_id, command_id);

CREATE TABLE outbox (
  tenant_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  aggregate_kind TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_revision BIGINT NOT NULL,
  event_kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  PRIMARY KEY (tenant_id, event_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE INDEX outbox_pending ON outbox(delivered_at, created_at, event_id);

-- BEGIN cognitive-app-v1
-- Only new cognitive bindings use these exact identities. Old installations,
-- UI-only ownership and personal windows retain their original rows and IDs.
CREATE UNIQUE INDEX app_installations_exact_identity
  ON app_installations(tenant_id, app_id, installation_id);
CREATE UNIQUE INDEX app_view_instances_exact_identity
  ON app_view_instances(tenant_id, view_id, owner_principal_id, project_id, app_id, package_version);

CREATE TABLE cognitive_app_versions (
  tenant_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 100),
  installation_id TEXT NOT NULL,
  definition_hash TEXT NOT NULL CHECK (length(definition_hash) = 64),
  definition_json TEXT NOT NULL CHECK (length(definition_json) BETWEEN 2 AND 262144),
  installed_by_principal_id TEXT NOT NULL,
  installed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, app_id, version),
  UNIQUE (tenant_id, app_id, version, definition_hash),
  FOREIGN KEY (tenant_id, app_id, installation_id)
    REFERENCES app_installations(tenant_id, app_id, installation_id)
);

CREATE TABLE cognitive_app_grants (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  version TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','disabled')),
  revision BIGINT NOT NULL CHECK (revision > 0),
  consented_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, app_id, version),
  FOREIGN KEY (tenant_id, app_id, version)
    REFERENCES cognitive_app_versions(tenant_id, app_id, version)
);
CREATE INDEX cognitive_app_grants_by_principal
  ON cognitive_app_grants(tenant_id, principal_id, state, app_id, version);

-- A stable saving authority is shared by personal connections. It is not a
-- URL or a Host credential alias; replacing the saved data requires a new ID.
CREATE TABLE cognitive_app_authorities (
  tenant_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  service_id TEXT NOT NULL CHECK (length(service_id) BETWEEN 1 AND 200),
  data_authority_id TEXT NOT NULL CHECK (length(data_authority_id) BETWEEN 1 AND 200),
  PRIMARY KEY (tenant_id, app_id, instance_id),
  UNIQUE (tenant_id, app_id, service_id, data_authority_id),
  UNIQUE (tenant_id, app_id, instance_id, service_id, data_authority_id),
  FOREIGN KEY (tenant_id, app_id, instance_id)
    REFERENCES app_instances(tenant_id, app_id, instance_id)
);

CREATE TABLE cognitive_app_connections (
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL CHECK (length(connection_id) BETWEEN 1 AND 100),
  owner_principal_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  data_authority_id TEXT NOT NULL,
  host_binding_id TEXT NOT NULL CHECK (length(host_binding_id) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN ('active','disabled','unavailable')),
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, connection_id),
  UNIQUE (tenant_id, connection_id, owner_principal_id, app_id, instance_id, service_id, data_authority_id),
  UNIQUE (tenant_id, connection_id, owner_principal_id, app_id, instance_id),
  FOREIGN KEY (tenant_id, app_id, instance_id, service_id, data_authority_id)
    REFERENCES cognitive_app_authorities(tenant_id, app_id, instance_id, service_id, data_authority_id)
);
CREATE INDEX cognitive_app_connections_by_owner
  ON cognitive_app_connections(tenant_id, owner_principal_id, state, app_id, instance_id, connection_id);

CREATE TABLE cognitive_app_view_bindings (
  tenant_id TEXT NOT NULL,
  view_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  version TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, view_id),
  FOREIGN KEY (tenant_id, view_id, owner_principal_id, project_id, app_id, version)
    REFERENCES app_view_instances(tenant_id, view_id, owner_principal_id, project_id, app_id, package_version),
  FOREIGN KEY (tenant_id, app_id, version)
    REFERENCES cognitive_app_versions(tenant_id, app_id, version),
  FOREIGN KEY (tenant_id, owner_principal_id, app_id, version)
    REFERENCES cognitive_app_grants(tenant_id, principal_id, app_id, version),
  FOREIGN KEY (tenant_id, connection_id, owner_principal_id, app_id, instance_id)
    REFERENCES cognitive_app_connections(tenant_id, connection_id, owner_principal_id, app_id, instance_id)
);

-- This is a side-effect admission ledger, not command_receipts or a business
-- request/result archive. JSON byte/shape budgets are also checked by Host.
-- Mutable grant/connection revisions are snapshots, never foreign keys to
-- current revisions: revocation cannot erase already admitted provenance.
CREATE TABLE cognitive_app_commands (
  tenant_id TEXT NOT NULL,
  command_id TEXT NOT NULL CHECK (length(command_id) BETWEEN 1 AND 100),
  app_id TEXT NOT NULL,
  version TEXT NOT NULL,
  definition_hash TEXT NOT NULL CHECK (length(definition_hash) = 64),
  instance_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  data_authority_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  connection_revision BIGINT NOT NULL CHECK (connection_revision > 0),
  grant_principal_id TEXT NOT NULL,
  grant_revision BIGINT NOT NULL CHECK (grant_revision > 0),
  project_id TEXT NOT NULL,
  operation_id TEXT NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 200),
  operation_scope TEXT NOT NULL CHECK (operation_scope IN ('project','objects')),
  effect TEXT NOT NULL CHECK (effect IN ('write','execute')),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human','agent')),
  actor_principal_id TEXT NOT NULL,
  actor_actant_id TEXT NOT NULL,
  initiating_human_actant_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('human','input','task-run')),
  runtime_input_id TEXT,
  runtime_session_id TEXT,
  runtime_schedule_id TEXT,
  runtime_task_run_event_id TEXT,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  resources_json TEXT NOT NULL CHECK (length(resources_json) BETWEEN 2 AND 32768),
  revision BIGINT NOT NULL CHECK (revision > 0),
  state TEXT NOT NULL CHECK (state IN ('admitted','dispatching','unknown','committed','rejected','cancelled')),
  receipt_ref TEXT CHECK (receipt_ref IS NULL OR length(receipt_ref) BETWEEN 1 AND 200),
  receipt_hash TEXT CHECK (receipt_hash IS NULL OR length(receipt_hash) = 64),
  receipt_summary_json TEXT CHECK (receipt_summary_json IS NULL OR length(receipt_summary_json) BETWEEN 2 AND 65536),
  committed_at TEXT,
  projection_state TEXT NOT NULL CHECK (projection_state IN ('none','pending','projected')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, command_id),
  FOREIGN KEY (tenant_id, app_id, version, definition_hash)
    REFERENCES cognitive_app_versions(tenant_id, app_id, version, definition_hash),
  FOREIGN KEY (tenant_id, grant_principal_id, app_id, version)
    REFERENCES cognitive_app_grants(tenant_id, principal_id, app_id, version),
  FOREIGN KEY (tenant_id, connection_id, actor_principal_id, app_id, instance_id, service_id, data_authority_id)
    REFERENCES cognitive_app_connections(tenant_id, connection_id, owner_principal_id, app_id, instance_id, service_id, data_authority_id),
  FOREIGN KEY (tenant_id, app_id, instance_id, service_id, data_authority_id)
    REFERENCES cognitive_app_authorities(tenant_id, app_id, instance_id, service_id, data_authority_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id),
  CHECK (actor_principal_id = grant_principal_id),
  CHECK (
    (actor_kind = 'human' AND source_kind = 'human'
      AND actor_actant_id = initiating_human_actant_id
      AND runtime_input_id IS NULL AND runtime_session_id IS NULL
      AND runtime_schedule_id IS NULL AND runtime_task_run_event_id IS NULL)
    OR (actor_kind = 'agent' AND source_kind = 'input'
      AND runtime_input_id IS NOT NULL AND runtime_session_id IS NULL
      AND runtime_schedule_id IS NULL AND runtime_task_run_event_id IS NULL)
    OR (actor_kind = 'agent' AND source_kind = 'task-run'
      AND runtime_session_id IS NOT NULL AND runtime_schedule_id IS NOT NULL
      AND runtime_task_run_event_id IS NOT NULL)
  ),
  CHECK (
    (state = 'committed' AND receipt_ref IS NOT NULL AND receipt_hash IS NOT NULL
      AND committed_at IS NOT NULL AND receipt_summary_json IS NOT NULL)
    OR (state = 'rejected' AND receipt_ref IS NOT NULL AND receipt_hash IS NOT NULL
      AND committed_at IS NULL AND receipt_summary_json IS NULL AND projection_state = 'none')
    OR (state IN ('admitted','dispatching','unknown','cancelled')
      AND receipt_ref IS NULL AND receipt_hash IS NULL AND committed_at IS NULL
      AND receipt_summary_json IS NULL AND projection_state = 'none')
  )
);
CREATE INDEX cognitive_app_commands_by_project
  ON cognitive_app_commands(tenant_id, project_id, state, command_id);
CREATE INDEX cognitive_app_commands_by_input
  ON cognitive_app_commands(tenant_id, runtime_input_id, command_id);
CREATE INDEX cognitive_app_commands_by_task_run
  ON cognitive_app_commands(tenant_id, runtime_session_id, runtime_schedule_id, runtime_task_run_event_id, command_id);
CREATE INDEX cognitive_app_commands_by_state
  ON cognitive_app_commands(tenant_id, state, updated_at, command_id);
-- END cognitive-app-v1

-- BEGIN cognitive-app-registration-v1
-- Personal explicit imports are metadata associations, not grants or UI byte
-- ownership. Exact immutable declarations and first installers remain intact.
CREATE TABLE cognitive_app_registrations (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  version TEXT NOT NULL,
  definition_hash TEXT NOT NULL CHECK (length(definition_hash) = 64),
  registered_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, app_id, version),
  FOREIGN KEY (tenant_id, app_id, version, definition_hash)
    REFERENCES cognitive_app_versions(tenant_id, app_id, version, definition_hash)
);
CREATE INDEX cognitive_app_registrations_by_version
  ON cognitive_app_registrations(tenant_id, app_id, version, definition_hash);
-- END cognitive-app-registration-v1

-- BEGIN performance-indexes-v13
CREATE INDEX outbox_pending_tenant_kind ON outbox(tenant_id, event_kind, created_at, event_id) WHERE delivered_at IS NULL;
CREATE INDEX outbox_by_aggregate ON outbox(tenant_id, aggregate_kind, aggregate_id, aggregate_revision DESC, event_id);
CREATE INDEX projects_active_by_updated ON projects(tenant_id, updated_at DESC, project_id) WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX conversations_by_tenant_updated ON conversations(tenant_id, updated_at DESC, conversation_id) WHERE archived_at IS NULL;
CREATE INDEX conversations_by_project_archived ON conversations(tenant_id, project_id, updated_at DESC, conversation_id) WHERE archived_at IS NOT NULL;
CREATE INDEX tasks_active_by_rank ON tasks(tenant_id, order_rank, task_id) WHERE deleted_at IS NULL;
CREATE INDEX tasks_active_by_creator ON tasks(tenant_id, created_by_principal_id, task_id) WHERE deleted_at IS NULL;
CREATE INDEX tasks_active_counts ON tasks(tenant_id, project_id, execution, assignee_id) WHERE deleted_at IS NULL;
CREATE INDEX content_active_by_updated ON content_entries(tenant_id, updated_at DESC, content_id DESC) WHERE deleted_at IS NULL;
CREATE INDEX content_project_by_created ON content_entries(tenant_id, project_id, created_at DESC, content_id DESC) WHERE deleted_at IS NULL;
CREATE INDEX content_project_by_title ON content_entries(tenant_id, project_id, title, content_id) WHERE deleted_at IS NULL;
CREATE INDEX receipts_by_input_committed ON command_receipts(tenant_id, runtime_input_id, committed_at, command_id);
CREATE INDEX task_responses_by_author ON task_responses(tenant_id, task_id, author_actant_id, created_at DESC, response_id DESC);
CREATE INDEX cog_cmds_recoverable ON cognitive_app_commands(tenant_id, command_id) WHERE state IN ('dispatching','unknown');
CREATE INDEX cog_cmds_pending_proj ON cognitive_app_commands(tenant_id, command_id) WHERE state = 'committed' AND projection_state = 'pending';
CREATE INDEX cog_conns_by_owner_app ON cognitive_app_connections(tenant_id, owner_principal_id, app_id, connection_id);
CREATE INDEX task_run_links_stop_pending ON task_run_links(tenant_id, sequence) WHERE bridge_stop_requested = 1;
CREATE INDEX task_run_links_control_pending ON task_run_links(tenant_id, sequence) WHERE bridge_control_pending IS NOT NULL;
CREATE INDEX task_run_links_watched ON task_run_links(tenant_id, sequence) WHERE bridge_paused = 0 AND bridge_source_stopped = 0 AND bridge_stop_requested = 0 AND bridge_control_pending IS NULL;
-- END performance-indexes-v13

-- BEGIN dialogue-channels-v14
-- Trusted host ledger mapping external/internal subjects to Runtime principals.
CREATE TABLE principal_identities (
  tenant_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  platform_principal_id TEXT NOT NULL,
  runtime_principal_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('owner','member','shared_member','external_peer','channel_group')),
  provider_kind TEXT NOT NULL CHECK (provider_kind IN ('local','team','wechat','wecom','feishu','dingtalk','telegram','discord')),
  provider_account_id TEXT NOT NULL,
  external_subject_id TEXT NOT NULL,
  display_name TEXT,
  verified_by TEXT NOT NULL CHECK (verified_by IN ('host_bootstrap','qr_user_info','claim_code','manual_owner','team_operator')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (tenant_id, identity_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE UNIQUE INDEX principal_identities_active_external ON principal_identities(tenant_id, provider_kind, provider_account_id, external_subject_id) WHERE revoked_at IS NULL;
CREATE INDEX principal_identities_by_platform ON principal_identities(tenant_id, platform_principal_id, revoked_at, identity_id);
CREATE INDEX principal_identities_by_runtime ON principal_identities(tenant_id, runtime_principal_id, revoked_at, identity_id);

CREATE TABLE channel_accounts (
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('wechat','wecom','feishu','dingtalk','telegram','discord')),
  external_account_id TEXT NOT NULL,
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 180),
  credential_ref TEXT NOT NULL,
  owner_identity_id TEXT,
  owner_peer_id TEXT,
  account_role TEXT NOT NULL DEFAULT 'owner' CHECK (account_role IN ('owner','shared_invitee')),
  bound_member_id TEXT,
  claim_code_hash TEXT CHECK (claim_code_hash IS NULL OR length(claim_code_hash) = 64),
  claim_expires_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('connecting','online','reconnecting','paused','auth_expired','error','stopped')),
  auto_reply BIGINT NOT NULL DEFAULT 1 CHECK (auto_reply IN (0,1)),
  sync_ui_replies BIGINT NOT NULL DEFAULT 1 CHECK (sync_ui_replies IN (0,1)),
  allow_external_peers BIGINT NOT NULL DEFAULT 0 CHECK (allow_external_peers IN (0,1)),
  allow_groups BIGINT NOT NULL DEFAULT 0 CHECK (allow_groups IN (0,1)),
  conversation_id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0),
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 500),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (tenant_id, account_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations(tenant_id, conversation_id),
  FOREIGN KEY (tenant_id, owner_identity_id) REFERENCES principal_identities(tenant_id, identity_id)
);
CREATE UNIQUE INDEX channel_accounts_active_external ON channel_accounts(tenant_id, owner_principal_id, channel, external_account_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX channel_accounts_active_conversation ON channel_accounts(tenant_id, conversation_id) WHERE deleted_at IS NULL;
CREATE INDEX channel_accounts_by_owner ON channel_accounts(tenant_id, owner_principal_id, updated_at DESC, account_id DESC) WHERE deleted_at IS NULL;
CREATE INDEX channel_accounts_by_channel_external ON channel_accounts(tenant_id, channel, external_account_id, account_id) WHERE deleted_at IS NULL;
CREATE INDEX channel_accounts_active_by_status ON channel_accounts(tenant_id, account_id) WHERE deleted_at IS NULL AND status <> 'paused';

CREATE TABLE channel_peer_bindings (
  tenant_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('owner_dm','shared_dm','external_dm','group')),
  peer_id TEXT NOT NULL,
  peer_name TEXT,
  identity_id TEXT NOT NULL,
  runtime_principal_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','muted','blocked')),
  last_inbound_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, binding_id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES channel_accounts(tenant_id, account_id),
  FOREIGN KEY (tenant_id, identity_id) REFERENCES principal_identities(tenant_id, identity_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations(tenant_id, conversation_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
);
CREATE UNIQUE INDEX channel_peer_bindings_unique_peer ON channel_peer_bindings(tenant_id, account_id, scope, peer_id);
CREATE INDEX channel_peer_by_conv ON channel_peer_bindings(tenant_id, conversation_id, state, binding_id);

CREATE TABLE channel_deliveries (
  tenant_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  external_message_id TEXT,
  runtime_session_id TEXT,
  runtime_input_id TEXT,
  runtime_event_seq BIGINT,
  origin TEXT NOT NULL CHECK (origin IN ('im','morphz_ui')),
  state TEXT NOT NULL CHECK (state IN ('pending','streaming','delivered','quarantined','failed')),
  peer_id TEXT,
  delivery_mode TEXT CHECK (delivery_mode IS NULL OR delivery_mode IN ('typing','progress_chunk','final_reply','error_notice','proactive_text')),
  reply_to_message_id TEXT,
  error_class TEXT CHECK (error_class IS NULL OR length(error_class) <= 200),
  attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, delivery_id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES channel_accounts(tenant_id, account_id)
);
CREATE UNIQUE INDEX channel_deliveries_inbound_dedup ON channel_deliveries(tenant_id, account_id, direction, external_message_id) WHERE direction = 'inbound' AND external_message_id IS NOT NULL;
CREATE UNIQUE INDEX channel_deliveries_outbound_dedup ON channel_deliveries(tenant_id, account_id, runtime_session_id, runtime_event_seq) WHERE direction = 'outbound' AND runtime_session_id IS NOT NULL AND runtime_event_seq IS NOT NULL;
CREATE INDEX channel_deliveries_by_account ON channel_deliveries(tenant_id, account_id, created_at DESC, delivery_id DESC);
CREATE INDEX channel_deliveries_by_input ON channel_deliveries(tenant_id, account_id, direction, runtime_input_id, created_at DESC, delivery_id DESC) WHERE runtime_input_id IS NOT NULL;
CREATE INDEX channel_deliveries_pending ON channel_deliveries(tenant_id, updated_at, delivery_id) WHERE state IN ('pending','streaming');
-- END dialogue-channels-v14

-- BEGIN web-search-settings-v15
CREATE TABLE web_search_settings (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('exa', 'firecrawl', 'deepseek')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  sealed_key TEXT CHECK (length(sealed_key) BETWEEN 1 AND 1500),
  revision BIGINT NOT NULL CHECK (revision > 0),
  PRIMARY KEY (tenant_id, principal_id, provider),
  CHECK (enabled = 0 OR sealed_key IS NOT NULL),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
-- END web-search-settings-v15

-- BEGIN tasks-collaboration-v16
CREATE INDEX tasks_active_by_delivery ON tasks(tenant_id, delivery, created_by_principal_id, order_rank, task_id) WHERE deleted_at IS NULL AND delivery = 'ready';
CREATE INDEX tasks_active_by_assignee_state ON tasks(tenant_id, assignee_id, execution, snooze_until, order_rank, task_id) WHERE deleted_at IS NULL;
CREATE INDEX task_responses_by_kind ON task_responses(tenant_id, task_id, kind, created_at DESC, response_id DESC);
CREATE INDEX task_version_refs_by_target ON task_version_refs(tenant_id, ref_kind, ref_id, task_id, revision);
-- END tasks-collaboration-v16

-- BEGIN projects-hub-v17
CREATE TABLE project_app_links (
  tenant_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  resource_id TEXT NOT NULL CHECK (length(resource_id) BETWEEN 1 AND 200),
  resource_kind TEXT NOT NULL CHECK (length(resource_kind) BETWEEN 1 AND 80),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 180),
  summary TEXT CHECK (summary IS NULL OR length(summary) BETWEEN 1 AND 500),
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_by_principal_id TEXT NOT NULL,
  created_by_actant_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (tenant_id, link_id),
  UNIQUE (tenant_id, app_id, instance_id, resource_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id),
  FOREIGN KEY (tenant_id, app_id, instance_id) REFERENCES app_instances(tenant_id, app_id, instance_id)
);
CREATE INDEX project_app_links_by_project ON project_app_links(tenant_id, project_id, deleted_at, updated_at DESC, link_id);
CREATE INDEX project_app_links_by_app ON project_app_links(tenant_id, app_id, instance_id, deleted_at, updated_at DESC, link_id);
-- END projects-hub-v17

-- BEGIN library-lifecycle-v18
CREATE INDEX content_live_by_updated ON content_entries(tenant_id, updated_at DESC, content_id DESC) WHERE archived_at IS NULL AND deleted_at IS NULL;
CREATE INDEX content_project_live_by_updated ON content_entries(tenant_id, project_id, updated_at DESC, content_id DESC) WHERE archived_at IS NULL AND deleted_at IS NULL;
CREATE INDEX content_pinned_live ON content_entries(tenant_id, pinned_at DESC, updated_at DESC, content_id DESC) WHERE pinned_at IS NOT NULL AND archived_at IS NULL AND deleted_at IS NULL;
CREATE INDEX content_archived_by_time ON content_entries(tenant_id, archived_at DESC, content_id DESC) WHERE archived_at IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX content_archived_by_size ON content_entries(tenant_id, byte_length DESC, archived_at DESC, content_id DESC) WHERE archived_at IS NOT NULL AND deleted_at IS NULL;
-- END library-lifecycle-v18

-- BEGIN library-star-v19
CREATE INDEX content_starred_live ON content_entries(tenant_id, starred_at DESC, updated_at DESC, content_id DESC) WHERE starred_at IS NOT NULL AND archived_at IS NULL AND deleted_at IS NULL;
-- END library-star-v19

-- BEGIN library-hardening-v20
CREATE INDEX project_app_links_active_by_resource ON project_app_links(tenant_id, resource_id) WHERE deleted_at IS NULL;
CREATE INDEX task_run_watch_sources_by_object ON task_run_watch_sources(tenant_id, source_object_id, task_id, run_number);
CREATE INDEX content_metadata_backfill ON content_entries(tenant_id, content_id) WHERE deleted_at IS NULL AND (preview_excerpt IS NULL OR byte_length = 0);
-- END library-hardening-v20

-- BEGIN writing-source-app-v21
CREATE INDEX content_source_app_live_by_updated ON content_entries(tenant_id, source_app_id, updated_at DESC, content_id DESC) WHERE source_app_id IS NOT NULL AND archived_at IS NULL AND deleted_at IS NULL;
CREATE INDEX content_project_source_app_live_by_updated ON content_entries(tenant_id, project_id, source_app_id, updated_at DESC, content_id DESC) WHERE source_app_id IS NOT NULL AND archived_at IS NULL AND deleted_at IS NULL;
CREATE INDEX content_source_app_pinned_live ON content_entries(tenant_id, source_app_id, pinned_at DESC, updated_at DESC, content_id DESC) WHERE source_app_id IS NOT NULL AND pinned_at IS NOT NULL AND archived_at IS NULL AND deleted_at IS NULL;
-- END writing-source-app-v21

-- BEGIN work-relations-graph-v22
CREATE INDEX relations_content_edges_by_updated ON work_relations(tenant_id, updated_at DESC, relation_id DESC) WHERE source_content_id IS NOT NULL AND target_content_id IS NOT NULL;
CREATE INDEX relations_content_pair ON work_relations(tenant_id, source_content_id, target_content_id, kind, relation_id) WHERE source_content_id IS NOT NULL AND target_content_id IS NOT NULL;
-- END work-relations-graph-v22

-- BEGIN collaborators-and-api-tokens-v23
CREATE TABLE collaborators (
  collaborator_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  actant_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
  role TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'revoked')),
  scopes_json TEXT NOT NULL,
  project_access TEXT NOT NULL CHECK (project_access IN ('none', 'selected', 'all')),
  project_ids_json TEXT NOT NULL,
  unfiled_task_access TEXT NOT NULL CHECK (unfiled_task_access IN ('assigned', 'all', 'none')),
  unfiled_doc_access TEXT NOT NULL CHECK (unfiled_doc_access IN ('linked', 'read', 'write', 'none')),
  context_sharing TEXT NOT NULL CHECK (context_sharing IN ('shared', 'isolated')),
  outbound_driver TEXT CHECK (outbound_driver IS NULL OR outbound_driver IN ('codex','claude-code','agy','gemini-cli','cursor-cli','acp','a2a','custom')),
  outbound_enabled INTEGER NOT NULL DEFAULT 1 CHECK (outbound_enabled IN (0, 1)),
  outbound_permission_policy TEXT NOT NULL DEFAULT 'inherit' CHECK (outbound_permission_policy IN ('inherit','readonly','workspace-write')),
  outbound_allow_background INTEGER NOT NULL DEFAULT 0 CHECK (outbound_allow_background IN (0, 1)),
  outbound_default_cwd TEXT,
  outbound_config_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (tenant_id, collaborator_id),
  UNIQUE (tenant_id, principal_id),
  UNIQUE (tenant_id, actant_id),
  UNIQUE (tenant_id, conversation_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations(tenant_id, conversation_id)
);

CREATE INDEX collaborators_by_owner ON collaborators(tenant_id, owner_principal_id, status, created_at DESC, collaborator_id DESC);
CREATE INDEX collaborators_by_principal ON collaborators(tenant_id, principal_id);
CREATE INDEX collaborators_by_conversation ON collaborators(tenant_id, conversation_id);

CREATE TABLE api_tokens (
  token_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  collaborator_id TEXT,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  expires_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (tenant_id, token_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id),
  FOREIGN KEY (tenant_id, collaborator_id) REFERENCES collaborators(tenant_id, collaborator_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX api_tokens_by_hash ON api_tokens(token_hash);
CREATE INDEX api_tokens_by_owner ON api_tokens(tenant_id, owner_principal_id, created_at DESC, token_id DESC);
CREATE INDEX api_tokens_by_collaborator ON api_tokens(tenant_id, collaborator_id, created_at DESC, token_id DESC);
-- END collaborators-and-api-tokens-v23

-- BEGIN collaborator-outbound-invocations-v24
CREATE TABLE collaborator_invocations (
  invocation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  collaborator_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  task_id TEXT,
  initiated_by_input_id TEXT,
  driver TEXT NOT NULL CHECK (driver IN ('codex','claude-code','agy','gemini-cli','cursor-cli','acp','a2a','custom')),
  status TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled')),
  prompt TEXT NOT NULL,
  cwd TEXT NOT NULL,
  permission_mode TEXT NOT NULL CHECK (permission_mode IN ('readonly','workspace-write','full-access')),
  external_session_id TEXT,
  resumed_session_id TEXT,
  output_text TEXT,
  progress_text TEXT,
  error_message TEXT,
  exit_code INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, invocation_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id),
  FOREIGN KEY (tenant_id, collaborator_id) REFERENCES collaborators(tenant_id, collaborator_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations(tenant_id, conversation_id)
);

CREATE INDEX collaborator_invocations_by_collaborator
  ON collaborator_invocations(tenant_id, collaborator_id, created_at DESC, invocation_id DESC);
CREATE INDEX collaborator_invocations_by_conversation
  ON collaborator_invocations(tenant_id, conversation_id, created_at DESC, invocation_id DESC);
CREATE INDEX collaborator_invocations_running
  ON collaborator_invocations(tenant_id, owner_principal_id, status, updated_at DESC)
  WHERE status = 'running';
-- END collaborator-outbound-invocations-v24

-- BEGIN cognitive-app-sdk-v1-v26
CREATE TABLE app_private_store (
  tenant_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  scope_key TEXT NOT NULL CHECK (length(scope_key) BETWEEN 1 AND 200),
  store_key TEXT NOT NULL CHECK (length(store_key) BETWEEN 1 AND 200),
  value_json TEXT NOT NULL CHECK (length(value_json) BETWEEN 2 AND 262144),
  revision BIGINT NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, app_id, principal_id, scope_key, store_key),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE INDEX idx_app_private_store_scope
  ON app_private_store(tenant_id, principal_id, app_id, scope_key, store_key);

CREATE TABLE cognitive_app_trust_policies (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  trust_tier TEXT NOT NULL CHECK (trust_tier IN ('air-gapped','connected')),
  conversation_read_tier TEXT NOT NULL CHECK (conversation_read_tier IN ('none','app-scoped','project','all')),
  allow_memory_read BIGINT NOT NULL DEFAULT 0 CHECK (allow_memory_read IN (0,1)),
  allow_network_egress BIGINT NOT NULL DEFAULT 0 CHECK (allow_network_egress IN (0,1)),
  allowed_egress_hosts_json TEXT NOT NULL DEFAULT '[]' CHECK (length(allowed_egress_hosts_json) BETWEEN 2 AND 16384),
  allow_workspace_files BIGINT NOT NULL DEFAULT 0 CHECK (allow_workspace_files IN (0,1)),
  revision BIGINT NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, app_id),
  CHECK (trust_tier = 'air-gapped' OR conversation_read_tier <> 'all'),
  CHECK (trust_tier = 'air-gapped' OR allow_memory_read = 0),
  CHECK (trust_tier = 'connected' OR (allow_network_egress = 0 AND allowed_egress_hosts_json = '[]')),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE INDEX idx_cognitive_app_trust_policies_tier
  ON cognitive_app_trust_policies(tenant_id, trust_tier, principal_id, app_id);

CREATE TABLE app_ui_package_assets (
  tenant_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  package_version TEXT NOT NULL,
  asset_path TEXT NOT NULL CHECK (length(asset_path) BETWEEN 1 AND 300),
  content_type TEXT NOT NULL CHECK (length(content_type) BETWEEN 1 AND 120),
  store_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_revision BIGINT NOT NULL CHECK (artifact_revision > 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  byte_length BIGINT NOT NULL CHECK (byte_length BETWEEN 1 AND 10000000),
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, app_id, package_version, asset_path),
  FOREIGN KEY (tenant_id, app_id, package_version)
    REFERENCES app_ui_packages(tenant_id, app_id, package_version)
);
CREATE INDEX idx_app_ui_package_assets_pkg
  ON app_ui_package_assets(tenant_id, app_id, package_version, asset_path);

CREATE TABLE cognitive_app_async_jobs (
  tenant_id TEXT NOT NULL,
  job_id TEXT NOT NULL CHECK (length(job_id) BETWEEN 1 AND 100),
  command_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
  progress_percent BIGINT CHECK (progress_percent IS NULL OR progress_percent BETWEEN 0 AND 100),
  progress_message TEXT CHECK (progress_message IS NULL OR length(progress_message) <= 500),
  cancel_requested BIGINT NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0,1)),
  result_summary_json TEXT CHECK (result_summary_json IS NULL OR length(result_summary_json) BETWEEN 2 AND 65536),
  error_message TEXT CHECK (error_message IS NULL OR length(error_message) <= 1000),
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, job_id),
  FOREIGN KEY (tenant_id, command_id)
    REFERENCES cognitive_app_commands(tenant_id, command_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, project_id)
);
CREATE INDEX idx_cognitive_app_async_jobs_cursor
  ON cognitive_app_async_jobs(tenant_id, owner_principal_id, app_id, updated_at DESC, job_id DESC);

CREATE TABLE cognitive_app_transport_configs (
  tenant_id TEXT NOT NULL,
  host_binding_id TEXT NOT NULL CHECK (length(host_binding_id) BETWEEN 1 AND 200),
  transport_mode TEXT NOT NULL CHECK (transport_mode IN ('in-process','local-ipc','remote-http')),
  transport_kind TEXT NOT NULL CHECK (transport_kind IN ('builtin','unix-socket','named-pipe','stdio','https','http-loopback')),
  endpoint_ref TEXT CHECK (endpoint_ref IS NULL OR length(endpoint_ref) BETWEEN 1 AND 500),
  command_json TEXT CHECK (command_json IS NULL OR length(command_json) BETWEEN 2 AND 16384),
  revision BIGINT NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, host_binding_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE INDEX idx_cognitive_app_transport_configs_mode
  ON cognitive_app_transport_configs(tenant_id, transport_mode, host_binding_id);
-- END cognitive-app-sdk-v1-v26

-- BEGIN object-origin-v27
CREATE INDEX receipts_by_object_origin ON command_receipts(tenant_id, result_ref, committed_at, command_id)
  WHERE runtime_input_id IS NOT NULL AND operation IN ('create-task','create-project','create-project-for-content','record-content');
-- END object-origin-v27

-- BEGIN shared-agent-v29
CREATE INDEX channel_accounts_by_role_member
  ON channel_accounts(tenant_id, owner_principal_id, account_role, bound_member_id, account_id)
  WHERE deleted_at IS NULL;

CREATE TABLE shared_members (
  tenant_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  member_principal_id TEXT NOT NULL,
  runtime_principal_id TEXT NOT NULL,
  dialogue_project_id TEXT NOT NULL,
  dialogue_conversation_id TEXT NOT NULL,
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
  relationship_label TEXT CHECK (relationship_label IS NULL OR length(relationship_label) BETWEEN 1 AND 60),
  status TEXT NOT NULL CHECK (status IN ('active','paused','revoked')),
  permissions_json TEXT NOT NULL CHECK (length(permissions_json) BETWEEN 2 AND 16384),
  quota_json TEXT CHECK (quota_json IS NULL OR length(quota_json) BETWEEN 2 AND 4096),
  revision BIGINT NOT NULL CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (tenant_id, member_id),
  UNIQUE (tenant_id, member_principal_id),
  UNIQUE (tenant_id, runtime_principal_id),
  UNIQUE (tenant_id, dialogue_conversation_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id),
  FOREIGN KEY (tenant_id, dialogue_project_id) REFERENCES projects(tenant_id, project_id),
  FOREIGN KEY (tenant_id, dialogue_conversation_id) REFERENCES conversations(tenant_id, conversation_id)
);
CREATE INDEX shared_members_by_owner
  ON shared_members(tenant_id, owner_principal_id, status, updated_at DESC, member_id DESC);

CREATE TABLE shared_invitations (
  tenant_id TEXT NOT NULL,
  invitation_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('wechat','wecom','feishu','dingtalk','telegram','discord','any')),
  account_id TEXT,
  code_hash TEXT NOT NULL CHECK (length(code_hash) = 64),
  code_hint TEXT NOT NULL CHECK (length(code_hint) BETWEEN 1 AND 16),
  status TEXT NOT NULL CHECK (status IN ('pending','claimed','expired','revoked')),
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  claimed_peer_id TEXT,
  claimed_account_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, invitation_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES shared_members(tenant_id, member_id)
);
CREATE INDEX shared_invitations_by_member
  ON shared_invitations(tenant_id, owner_principal_id, member_id, created_at DESC, invitation_id DESC);
CREATE INDEX shared_invitations_pending_hash
  ON shared_invitations(tenant_id, code_hash)
  WHERE status = 'pending';

CREATE TABLE shared_quota_usage (
  tenant_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  period_key TEXT NOT NULL CHECK (length(period_key) BETWEEN 1 AND 32),
  message_count BIGINT NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  input_tokens BIGINT NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens BIGINT NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, member_id, period_key),
  FOREIGN KEY (tenant_id, member_id) REFERENCES shared_members(tenant_id, member_id)
);
-- END shared-agent-v29

-- BEGIN content-tags-v30
CREATE TABLE content_tags (
  tenant_id TEXT NOT NULL,
  content_id TEXT NOT NULL,
  tag_key TEXT NOT NULL CHECK (length(tag_key) BETWEEN 1 AND 64),
  tag_label TEXT NOT NULL CHECK (length(tag_label) BETWEEN 1 AND 64),
  created_at TEXT NOT NULL,
  created_by_principal_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, content_id, tag_key),
  FOREIGN KEY (tenant_id, content_id) REFERENCES content_entries(tenant_id, content_id) ON DELETE CASCADE
);
CREATE INDEX content_tags_by_tag ON content_tags(tenant_id, tag_key, content_id, tag_label);
CREATE INDEX content_tags_by_content ON content_tags(tenant_id, content_id, created_at, tag_key);
-- END content-tags-v30

-- BEGIN cognitive-app-blobs-v33
CREATE TABLE app_blobs (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  blob_id TEXT NOT NULL CHECK (length(blob_id) BETWEEN 1 AND 100),
  file_name TEXT NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  mime_type TEXT NOT NULL CHECK (length(mime_type) BETWEEN 1 AND 120),
  store_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_revision BIGINT NOT NULL CHECK (artifact_revision > 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  byte_length BIGINT NOT NULL CHECK (byte_length BETWEEN 1 AND 536870912),
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  PRIMARY KEY (tenant_id, principal_id, app_id, blob_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)
);
CREATE INDEX idx_app_blobs_cursor
  ON app_blobs(tenant_id, principal_id, app_id, created_at DESC, blob_id DESC)
  WHERE deleted_at IS NULL;
-- END cognitive-app-blobs-v33
