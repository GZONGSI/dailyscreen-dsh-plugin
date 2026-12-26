"""业务事实的持久化：每个数据目录一份 SQLite 文件，WAL + 短事务。

设计约束（见 docs/architecture.md）：写入必须可靠、schema 版本单调，
Core 只做短事务，不做长连接里的大批量搬运。
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

DB_FILENAME = "dailyscreen.sqlite3"
SCHEMA_VERSION = 44

_SCHEMA_V1 = (
    """
    CREATE TABLE receipts (
      request_id   TEXT PRIMARY KEY,
      command_name TEXT NOT NULL,
      actor_id     TEXT NOT NULL,
      status       TEXT NOT NULL,
      created_at   TEXT NOT NULL,
      result_json  TEXT NOT NULL
    )
    """,
    "CREATE INDEX receipts_created_at ON receipts (created_at)",
)

#: schema 3：导入受理事实、逐来源批次与每日入选。
#:
#: 受理（`import_requests` + `import_sources`）先于任何批次落库，固定请求身份、
#: 操作者、北京时间导入日与每个来源的内容摘要；`import_batches` 按
#: （请求, 来源位置）唯一，续跑时只补没有批次的来源。
_SCHEMA_V3 = (
    """
    CREATE TABLE import_requests (
      request_id   TEXT PRIMARY KEY,
      command      TEXT NOT NULL,
      actor_id     TEXT NOT NULL,
      fingerprint  TEXT NOT NULL,
      import_date  TEXT NOT NULL,
      created_at   TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE import_sources (
      request_id   TEXT NOT NULL,
      position     INTEGER NOT NULL,
      kind         TEXT NOT NULL,
      source_name  TEXT NOT NULL,
      staging_id   TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      archive_name TEXT NOT NULL,
      PRIMARY KEY (request_id, position)
    )
    """,
    """
    CREATE TABLE import_batches (
      batch_id      TEXT PRIMARY KEY,
      request_id    TEXT NOT NULL,
      position      INTEGER NOT NULL,
      source_kind   TEXT NOT NULL,
      source_name   TEXT NOT NULL,
      source_ref    TEXT NOT NULL DEFAULT '',
      import_date   TEXT NOT NULL,
      received_at   TEXT NOT NULL,
      status        TEXT NOT NULL,
      declared_total INTEGER,
      parsed_count  INTEGER NOT NULL,
      unique_count  INTEGER NOT NULL,
      recognized_count INTEGER NOT NULL,
      skipped_count INTEGER NOT NULL,
      new_count     INTEGER NOT NULL,
      merged_count  INTEGER NOT NULL,
      reopened_count INTEGER NOT NULL,
      error_code    TEXT,
      error_message TEXT,
      completed_at  TEXT,
      UNIQUE (request_id, position)
    )
    """,
    "CREATE INDEX import_batches_received ON import_batches (received_at)",
    """
    CREATE TABLE batch_stocks (
      batch_id     TEXT NOT NULL,
      row_no       INTEGER NOT NULL,
      position     INTEGER NOT NULL,
      label        TEXT NOT NULL,
      raw_code     TEXT NOT NULL,
      normalized_code TEXT NOT NULL,
      outcome      TEXT NOT NULL,
      security_id  TEXT,
      reason       TEXT,
      effect       TEXT,
      PRIMARY KEY (batch_id, row_no)
    )
    """,
    """
    CREATE TABLE candidates (
      candidate_id  TEXT PRIMARY KEY,
      security_id   TEXT NOT NULL UNIQUE,
      state         TEXT NOT NULL,
      queue_order   INTEGER NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_action_at TEXT,
      action_result TEXT
    )
    """,
    "CREATE INDEX candidates_queue ON candidates (queue_order)",
    """
    CREATE TABLE daily_selections (
      security_id TEXT NOT NULL,
      import_date TEXT NOT NULL,
      batch_id    TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (security_id, import_date)
    )
    """,
    """
    CREATE TABLE selection_sources (
      security_id TEXT NOT NULL,
      import_date TEXT NOT NULL,
      batch_id    TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (security_id, import_date, batch_id)
    )
    """,
)

#: schema 4：批次上补「原件摘要」与「实际读法」，供结果页/续跑核对。
_SCHEMA_V4 = (
    "ALTER TABLE import_batches ADD COLUMN content_digest TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE import_batches ADD COLUMN structure_json TEXT NOT NULL DEFAULT '{}'",
)

#: schema 5：重放可以核对已经验证且正常清理的重传引用。
_SCHEMA_V5 = (
    """
    CREATE TABLE import_verified_uploads (
      request_id TEXT NOT NULL,
      position   INTEGER NOT NULL,
      staging_id TEXT NOT NULL,
      PRIMARY KEY (request_id, position, staging_id),
      FOREIGN KEY (request_id, position) REFERENCES import_sources (request_id, position)
    )
    """,
)

#: schema 6：批次内确认（待选择/待确认的选项与实际选择）与可编辑的代码草稿。
#:
#: `selection_json` 保存"需要用户选择什么"（工作表/代码列/补录链接代码的选项与最小预览），
#: `resolved_json` 保存已确认的解析选项与每次确认的实际选择：两者都只描述业务事实，
#: 重新解析仍按受理时保存的原件进行，因此确认沿用原来源与导入日。
_SCHEMA_V6 = (
    "ALTER TABLE import_batches ADD COLUMN selection_json TEXT NOT NULL DEFAULT '{}'",
    "ALTER TABLE import_batches ADD COLUMN resolved_json TEXT NOT NULL DEFAULT '{}'",
    """
    CREATE TABLE import_drafts (
      draft_id    TEXT PRIMARY KEY,
      body        TEXT NOT NULL,
      revision    INTEGER NOT NULL,
      updated_at  TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE import_handoffs (
      handoff_id  TEXT PRIMARY KEY,
      source      TEXT NOT NULL,
      codes       TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      applied_at  TEXT,
      applied_mode TEXT,
      applied_revision INTEGER
    )
    """,
    "CREATE INDEX import_handoffs_pending ON import_handoffs (applied_at, created_at)",
)

#: schema 7：候选归类的处理记录、已查看标记与浏览位置。
#:
#: `candidates.revision` 是候选状态的写入版本：界面按它提交过期动作时能被 Core 认出来。
#: `candidate_history` 保留每次人工处理的来龙去脉（含导入发布时的首次入选与再次入选），
#: 与处理动作在同一事务提交。`classification_view` 只有一行：已应用的筛选、搜索、排序
#: 与浏览路径/游标都在这里持久化，重开后恢复同一位置；浏览路径本身由 service 解释。
_SCHEMA_V7 = (
    "ALTER TABLE candidates ADD COLUMN viewed_at TEXT",
    "ALTER TABLE candidates ADD COLUMN revision INTEGER NOT NULL DEFAULT 0",
    """
    CREATE TABLE candidate_history (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      candidate_id TEXT NOT NULL,
      action      TEXT NOT NULL,
      from_state  TEXT,
      to_state    TEXT NOT NULL,
      acted_at    TEXT NOT NULL,
      actor_id    TEXT NOT NULL DEFAULT '',
      request_id  TEXT NOT NULL DEFAULT ''
    )
    """,
    "CREATE INDEX candidate_history_candidate ON candidate_history (candidate_id, id)",
    """
    CREATE TABLE classification_view (
      id                   INTEGER PRIMARY KEY CHECK (id = 1),
      filters_json         TEXT NOT NULL DEFAULT '{}',
      search               TEXT NOT NULL DEFAULT '',
      result               TEXT,
      sort_json            TEXT NOT NULL DEFAULT '{}',
      path_json            TEXT NOT NULL DEFAULT '[]',
      cursor               INTEGER NOT NULL DEFAULT -1,
      round_started_at     TEXT,
      navigation_revision  INTEGER NOT NULL DEFAULT 0,
      updated_at           TEXT NOT NULL DEFAULT ''
    )
    """,
    "INSERT INTO classification_view (id) VALUES (1)",
)

#: 每个版本号对应把库从 `版本号 - 1` 推进到 `版本号` 的语句。
_SCHEMA_V8 = (
    """CREATE TABLE observation_memberships (
        security_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        PRIMARY KEY (security_id, group_id)
    )""",
)

#: schema 9：观察组、成员加入时间、观察浏览位置与个股笔记。
#:
#: 组只有创建、改名与删除：删除组只移除该组关系，不影响其他组、候选处理状态、
#: 来源、处理记录与笔记。组版本在改名和成员变化时推进，跨入口保存关系时据此识别
#: 过期操作。观察浏览位置与候选归类各自保存，读取不改变位置。
_SCHEMA_V9 = (
    """
    CREATE TABLE observation_groups (
      group_id    TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      is_default  INTEGER NOT NULL DEFAULT 0,
      revision    INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL DEFAULT '',
      updated_at  TEXT NOT NULL DEFAULT ''
    )
    """,
    "CREATE UNIQUE INDEX observation_groups_name ON observation_groups (name)",
    "INSERT INTO observation_groups (group_id, name, is_default, revision)"
    " VALUES ('default', '默认观察组', 1, 0)",
    # 兼容 schema 8 里只有两列的关系：旧行没有加入时间，保留关系并补空时间。
    "ALTER TABLE observation_memberships ADD COLUMN created_at TEXT NOT NULL DEFAULT ''",
    # schema 8 没有组表；旧关系里的组标识按原样补成组，避免已有关系在升级后消失。
    "INSERT OR IGNORE INTO observation_groups (group_id, name, is_default, revision)"
    " SELECT DISTINCT group_id, group_id, 0, 0 FROM observation_memberships",
    """
    CREATE TABLE observation_view (
      id                   INTEGER PRIMARY KEY CHECK (id = 1),
      group_id             TEXT,
      sort                 TEXT NOT NULL DEFAULT 'joined',
      current_security_id  TEXT,
      navigation_revision  INTEGER NOT NULL DEFAULT 0,
      updated_at           TEXT NOT NULL DEFAULT ''
    )
    """,
    "INSERT INTO observation_view (id) VALUES (1)",
    """
    CREATE TABLE notes (
      note_id     TEXT PRIMARY KEY,
      security_id TEXT NOT NULL,
      body        TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      revision    INTEGER NOT NULL DEFAULT 1
    )
    """,
    "CREATE INDEX notes_security ON notes (security_id, updated_at DESC, note_id DESC)",
)

#: schema 10：Market 的行情事实、覆盖与更新记录。
#:
#: 原始日线与因子分开保存，前复权序列按（原始价 × 锚点 / 当日因子）读取时派生；
#: `market_series` 只记录当前序列的来源、版本、锚点与检查到哪一天。更新轮次与逐股
#: 结果单独保存，进度、失败原因和实际日期都可读回；`market_auto_rounds` 保证同一
#: 自动时点只跑一次，重启后也不会重复执行。
_SCHEMA_V10 = (
    """
    CREATE TABLE market_series (
      security_id     TEXT PRIMARY KEY,
      adjust          TEXT NOT NULL,
      source          TEXT NOT NULL,
      series_version  INTEGER NOT NULL DEFAULT 1,
      fetched_at      TEXT NOT NULL,
      first_date      TEXT NOT NULL,
      latest_date     TEXT NOT NULL,
      row_count       INTEGER NOT NULL,
      anchor          REAL NOT NULL,
      asof_date       TEXT NOT NULL,
      checked_through TEXT NOT NULL,
      artifacts_json  TEXT NOT NULL DEFAULT '{}'
    )
    """,
    """
    CREATE TABLE market_raw_bars (
      security_id TEXT NOT NULL,
      trade_date  TEXT NOT NULL,
      open        REAL NOT NULL,
      high        REAL NOT NULL,
      low         REAL NOT NULL,
      close       REAL NOT NULL,
      volume_lots REAL NOT NULL,
      amount_yuan REAL,
      PRIMARY KEY (security_id, trade_date)
    ) WITHOUT ROWID
    """,
    """
    CREATE TABLE market_factors (
      security_id   TEXT NOT NULL,
      effective_date TEXT NOT NULL,
      end_date      TEXT NOT NULL,
      factor        REAL NOT NULL CHECK (factor > 0),
      PRIMARY KEY (security_id, effective_date)
    ) WITHOUT ROWID
    """,
    """
    CREATE TABLE market_turnover (
      security_id TEXT NOT NULL,
      trade_date  TEXT NOT NULL,
      pct         REAL NOT NULL CHECK (pct >= 0),
      source      TEXT NOT NULL,
      fetched_at  TEXT NOT NULL,
      PRIMARY KEY (security_id, trade_date)
    ) WITHOUT ROWID
    """,
    """
    CREATE TABLE market_calendar_days (
      trade_date TEXT PRIMARY KEY,
      month      TEXT NOT NULL,
      source     TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
    """,
    "CREATE INDEX market_calendar_days_month ON market_calendar_days (month)",
    """
    CREATE TABLE market_calendar_months (
      month      TEXT PRIMARY KEY,
      source     TEXT NOT NULL,
      status     TEXT NOT NULL,
      message    TEXT,
      updated_at TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE market_status_snapshots (
      snapshot_id       TEXT PRIMARY KEY,
      target_trade_date TEXT NOT NULL,
      status            TEXT NOT NULL,
      source            TEXT NOT NULL,
      calendar_source   TEXT,
      covered_markets   TEXT NOT NULL DEFAULT '[]',
      uncovered_markets TEXT NOT NULL DEFAULT '[]',
      message           TEXT,
      created_at        TEXT NOT NULL
    )
    """,
    "CREATE INDEX market_status_snapshots_created ON market_status_snapshots (created_at DESC)",
    """
    CREATE TABLE market_suspensions (
      snapshot_id TEXT NOT NULL,
      security_id TEXT NOT NULL,
      code        TEXT NOT NULL,
      name        TEXT NOT NULL DEFAULT '',
      kind        TEXT NOT NULL,
      start_date  TEXT NOT NULL,
      end_date    TEXT,
      reason      TEXT,
      source      TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, security_id, start_date)
    )
    """,
    "CREATE INDEX market_suspensions_security ON market_suspensions (security_id, start_date)",
    """
    CREATE TABLE market_runs (
      run_id           TEXT PRIMARY KEY,
      trigger          TEXT NOT NULL,
      scope            TEXT NOT NULL,
      status           TEXT NOT NULL,
      phase            TEXT NOT NULL,
      target_date      TEXT,
      total            INTEGER NOT NULL DEFAULT 0,
      done             INTEGER NOT NULL DEFAULT 0,
      failed           INTEGER NOT NULL DEFAULT 0,
      skipped          INTEGER NOT NULL DEFAULT 0,
      current_security TEXT,
      message          TEXT,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      started_at       TEXT NOT NULL,
      finished_at      TEXT,
      elapsed_ms       INTEGER
    )
    """,
    "CREATE INDEX market_runs_started ON market_runs (started_at DESC)",
    """
    CREATE TABLE market_run_items (
      run_id         TEXT NOT NULL,
      security_id    TEXT NOT NULL,
      position       INTEGER NOT NULL,
      status         TEXT NOT NULL,
      message        TEXT,
      source         TEXT,
      trade_date     TEXT,
      latest_before  TEXT,
      latest_after   TEXT,
      elapsed_ms     INTEGER,
      request_start  TEXT,
      PRIMARY KEY (run_id, security_id)
    )
    """,
    """
    CREATE TABLE market_auto_rounds (
      run_date   TEXT NOT NULL,
      slot       INTEGER NOT NULL,
      run_id     TEXT NOT NULL,
      started_at TEXT NOT NULL,
      PRIMARY KEY (run_date, slot)
    )
    """,
)

#: schema 11：登记每轮计划覆盖的证券，单股请求可核对活动轮次是否包含本股。
_SCHEMA_V11 = (
    """
    CREATE TABLE market_run_targets (
      run_id      TEXT NOT NULL,
      security_id TEXT NOT NULL,
      PRIMARY KEY (run_id, security_id)
    )
    """,
    "CREATE INDEX market_run_targets_security ON market_run_targets (security_id)",
)

#: schema 12：协作的最小关联事实（Session、交付、输入依据、在途写入与冲突）。
#:
#: 只保存 DSH 没有的领域事实：原生 Session/消息/工具调用的 ID 关联、这条输入采用的
#: 固定范围与授权、手动挂起标记、已领取且尚未结算的写入，以及人工请求与 Agent 写入
#: 相撞时的待裁决请求。不复制会话正文、原生队列或完整执行状态机。
#:
#: 时间统一存 UTC 文本（`utc_stamp`），范围/引用/授权/对象列表存规范 JSON
#: （`domain.canonical_json`）。索引只覆盖实际查询：按 Session 取交付/输入/写入/冲突，
#: 按对象与状态找在途写入和待裁决冲突。
_SCHEMA_V12 = (
    """
    CREATE TABLE collab_sessions (
      session_id        TEXT PRIMARY KEY,
      title             TEXT,
      linked_at         TEXT NOT NULL,
      hold_state        TEXT NOT NULL DEFAULT 'none',
      hold_reason       TEXT,
      held_at           TEXT,
      released_at       TEXT,
      parent_session_id TEXT,
      parent_input_id   TEXT,
      run_id            TEXT,
      provider          TEXT,
      local             INTEGER NOT NULL DEFAULT 0
    )
    """,
    "CREATE INDEX collab_sessions_parent ON collab_sessions (parent_session_id)",
    """
    CREATE TABLE collab_deliveries (
      delivery_id       TEXT PRIMARY KEY,
      request_id        TEXT NOT NULL UNIQUE,
      session_id        TEXT NOT NULL,
      scope_json        TEXT NOT NULL,
      reference_json    TEXT NOT NULL,
      label             TEXT NOT NULL,
      token             TEXT NOT NULL UNIQUE,
      draft_text        TEXT NOT NULL,
      created_at        TEXT NOT NULL,
      state             TEXT NOT NULL,
      input_id          TEXT,
      native_message_id TEXT,
      FOREIGN KEY (session_id) REFERENCES collab_sessions (session_id)
    )
    """,
    "CREATE INDEX collab_deliveries_session ON collab_deliveries (session_id, created_at)",
    """
    CREATE TABLE collab_inputs (
      input_id            TEXT PRIMARY KEY,
      session_id          TEXT NOT NULL,
      native_message_id   TEXT NOT NULL,
      delivery_id         TEXT,
      parent_input_id     TEXT,
      scope_json          TEXT NOT NULL,
      reference_json      TEXT,
      authorization_json  TEXT NOT NULL,
      created_at          TEXT NOT NULL,
      UNIQUE (session_id, native_message_id),
      FOREIGN KEY (session_id) REFERENCES collab_sessions (session_id)
    )
    """,
    "CREATE INDEX collab_inputs_session ON collab_inputs (session_id, created_at)",
    """
    CREATE TABLE collab_writes (
      request_id    TEXT PRIMARY KEY,
      session_id    TEXT NOT NULL,
      input_id      TEXT NOT NULL,
      tool_call_id  TEXT,
      object_kind   TEXT NOT NULL,
      object_id     TEXT NOT NULL,
      objects_json  TEXT NOT NULL,
      state         TEXT NOT NULL,
      started_at    TEXT NOT NULL,
      settled_at    TEXT,
      settle_note   TEXT
    )
    """,
    "CREATE INDEX collab_writes_state ON collab_writes (state, started_at)",
    "CREATE INDEX collab_writes_session ON collab_writes (session_id, state)",
    """
    CREATE TABLE collab_conflicts (
      conflict_id           TEXT PRIMARY KEY,
      object_kind           TEXT NOT NULL,
      object_id             TEXT NOT NULL,
      agent_session_id      TEXT NOT NULL,
      agent_write_request_id TEXT NOT NULL,
      agent_input_id        TEXT NOT NULL,
      agent_tool_call_id    TEXT,
      human_request_id      TEXT NOT NULL,
      human_actor_id        TEXT NOT NULL,
      human_command         TEXT NOT NULL,
      human_input_json      TEXT NOT NULL,
      human_summary         TEXT NOT NULL,
      state                 TEXT NOT NULL,
      created_at            TEXT NOT NULL,
      decided_at            TEXT,
      note                  TEXT
    )
    """,
    "CREATE INDEX collab_conflicts_state ON collab_conflicts (state, created_at)",
    "CREATE INDEX collab_conflicts_session ON collab_conflicts (agent_session_id, state)",
    "CREATE INDEX collab_conflicts_object ON collab_conflicts (object_kind, object_id, state)",
)

#: schema 13：冲突保存人工请求的原始身份与多对象/多写入。
#:
#: `human_fingerprint` 是 `Core.execute` 按规范内容算出的请求指纹：同 requestId 的
#: 人工请求重试必须与此一致，human-wins 收尾也按它记回执，刷新过版本后仍算同一件事。
#: `objects_json` / `agent_writes_json` 保存一次冲突涉及的全部对象与全部 Agent 写入；
#: 旧行（默认空数组）读取时回退到主对象与主写入字段。
_SCHEMA_V13 = (
    "ALTER TABLE collab_conflicts ADD COLUMN human_fingerprint TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE collab_conflicts ADD COLUMN objects_json TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE collab_conflicts ADD COLUMN agent_writes_json TEXT NOT NULL DEFAULT '[]'",
)

#: schema 14：研究固定输入、结构化成果版本与未完成的发布。
#:
#: **Research 已退役**：这些表只为兼容旧库与独立处置历史资料而保留；运行时不再读写，
#: 也不再在启动时补登记或清理。完整行情数据与成果正文保存在原数据目录的固定文件
#: （`snapshots/`、`artifacts/`），旧库只保存索引、口径、内容摘要与证据引用。
#: 旧库表与旧文件的清理由独立决定处理。
_SCHEMA_V14 = (
    """
    CREATE TABLE research_snapshots (
      snapshot_id      TEXT PRIMARY KEY,
      request_id       TEXT NOT NULL UNIQUE,
      actor_id         TEXT NOT NULL,
      label            TEXT NOT NULL DEFAULT '',
      captured_at      TEXT NOT NULL,
      requested_start  TEXT,
      requested_end    TEXT,
      adjust           TEXT NOT NULL,
      adjust_label     TEXT NOT NULL,
      securities_json  TEXT NOT NULL,
      summary_json     TEXT NOT NULL,
      metadata_json    TEXT NOT NULL,
      data_file        TEXT NOT NULL,
      data_digest      TEXT NOT NULL,
      row_count        INTEGER NOT NULL
    )
    """,
    "CREATE INDEX research_snapshots_captured ON research_snapshots (captured_at DESC)",
    """
    CREATE TABLE research_artifacts (
      artifact_id        TEXT PRIMARY KEY,
      title              TEXT NOT NULL,
      latest_version     INTEGER NOT NULL,
      latest_snapshot_id TEXT NOT NULL,
      created_at         TEXT NOT NULL,
      updated_at         TEXT NOT NULL
    )
    """,
    "CREATE INDEX research_artifacts_updated ON research_artifacts (updated_at DESC)",
    """
    CREATE TABLE research_artifact_versions (
      artifact_id    TEXT NOT NULL,
      version        INTEGER NOT NULL,
      snapshot_id    TEXT NOT NULL,
      session_id     TEXT,
      input_id       TEXT,
      title          TEXT NOT NULL,
      change_note    TEXT,
      claims_count   INTEGER NOT NULL DEFAULT 0,
      charts_count   INTEGER NOT NULL DEFAULT 0,
      evidence_count INTEGER NOT NULL DEFAULT 0,
      sources_json   TEXT NOT NULL DEFAULT '[]',
      methods_json   TEXT NOT NULL DEFAULT '[]',
      file           TEXT NOT NULL,
      digest         TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'published',
      error          TEXT,
      created_at     TEXT NOT NULL,
      PRIMARY KEY (artifact_id, version),
      FOREIGN KEY (artifact_id) REFERENCES research_artifacts (artifact_id)
    )
    """,
    "CREATE INDEX research_artifact_versions_snapshot"
    " ON research_artifact_versions (snapshot_id, artifact_id)",
    """
    CREATE TABLE research_publishes (
      request_id  TEXT PRIMARY KEY,
      artifact_id TEXT NOT NULL,
      version     INTEGER NOT NULL,
      file        TEXT NOT NULL,
      digest      TEXT NOT NULL,
      actor_id    TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at  TEXT NOT NULL
    )
    """,
)

#: schema 15：共享领域知识与方法版本、有效版本索引，以及关联输入的实际采用事实。
#:
#: **Research 已退役**：方法正文已迁移为随包 DSH Skill；这些表只为兼容旧库与独立处置
#: 历史资料而保留，运行时不再读写。旧采用记录与版本正文仍留在原数据目录。
_SCHEMA_V15 = (
    """
    CREATE TABLE research_knowledge_versions (
      kind         TEXT NOT NULL,
      name         TEXT NOT NULL,
      version      INTEGER NOT NULL,
      status       TEXT NOT NULL,
      title        TEXT NOT NULL,
      description  TEXT NOT NULL,
      body         TEXT NOT NULL,
      scope_json   TEXT NOT NULL,
      sources_json TEXT NOT NULL,
      cases_json   TEXT NOT NULL,
      author_json  TEXT NOT NULL,
      digest       TEXT NOT NULL,
      request_id   TEXT NOT NULL UNIQUE,
      created_at   TEXT NOT NULL,
      PRIMARY KEY (kind, name, version)
    )
    """,
    "CREATE INDEX research_knowledge_versions_created"
    " ON research_knowledge_versions (created_at DESC, kind, name)",
    """
    CREATE TABLE research_knowledge (
      kind           TEXT NOT NULL,
      name           TEXT NOT NULL,
      latest_version INTEGER NOT NULL,
      status         TEXT NOT NULL,
      title          TEXT NOT NULL,
      description    TEXT NOT NULL,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      PRIMARY KEY (kind, name)
    )
    """,
    "CREATE INDEX research_knowledge_updated ON research_knowledge (updated_at DESC)",
    """
    CREATE TABLE research_knowledge_adoptions (
      adoption_id    TEXT PRIMARY KEY,
      kind           TEXT NOT NULL,
      name           TEXT NOT NULL,
      version        INTEGER NOT NULL,
      content_digest TEXT NOT NULL,
      session_id     TEXT NOT NULL,
      input_id       TEXT NOT NULL,
      actor_id       TEXT NOT NULL,
      tool_call_id   TEXT,
      scope_json     TEXT NOT NULL,
      sources_json   TEXT NOT NULL,
      cases_json     TEXT NOT NULL,
      identity       TEXT NOT NULL,
      request_id     TEXT NOT NULL UNIQUE,
      adopted_at     TEXT NOT NULL,
      UNIQUE (input_id, kind, name, version)
    )
    """,
    "CREATE INDEX research_knowledge_adoptions_input"
    " ON research_knowledge_adoptions (input_id, adopted_at)",
    "CREATE INDEX research_knowledge_adoptions_name"
    " ON research_knowledge_adoptions (kind, name, version, adopted_at)",
)

#: schema 16：采用记录按实际调用会话区分。
#:
#: 子会话可以使用父会话登记的输入，但采用事实属于真正发起调用的会话；旧唯一键
#: `(input_id, kind, name, version)` 会把父子两次调用合并成同一条记录。这里重建
#: 采用表，保留旧行，并把唯一键改为 `(session_id, input_id, kind, name, version)`。
_SCHEMA_V16 = (
    """
    CREATE TABLE research_knowledge_adoptions_v16 (
      adoption_id    TEXT PRIMARY KEY,
      kind           TEXT NOT NULL,
      name           TEXT NOT NULL,
      version        INTEGER NOT NULL,
      content_digest TEXT NOT NULL,
      session_id     TEXT NOT NULL,
      input_id       TEXT NOT NULL,
      actor_id       TEXT NOT NULL,
      tool_call_id   TEXT,
      scope_json     TEXT NOT NULL,
      sources_json   TEXT NOT NULL,
      cases_json     TEXT NOT NULL,
      identity       TEXT NOT NULL,
      request_id     TEXT NOT NULL UNIQUE,
      adopted_at     TEXT NOT NULL,
      UNIQUE (session_id, input_id, kind, name, version)
    )
    """,
    "INSERT INTO research_knowledge_adoptions_v16"
    " (adoption_id, kind, name, version, content_digest, session_id, input_id, actor_id,"
    "  tool_call_id, scope_json, sources_json, cases_json, identity, request_id, adopted_at)"
    " SELECT adoption_id, kind, name, version, content_digest, session_id, input_id, actor_id,"
    "  tool_call_id, scope_json, sources_json, cases_json, identity, request_id, adopted_at"
    " FROM research_knowledge_adoptions",
    "DROP TABLE research_knowledge_adoptions",
    "ALTER TABLE research_knowledge_adoptions_v16 RENAME TO research_knowledge_adoptions",
    "CREATE INDEX research_knowledge_adoptions_input"
    " ON research_knowledge_adoptions (input_id, adopted_at)",
    "CREATE INDEX research_knowledge_adoptions_session"
    " ON research_knowledge_adoptions (session_id, adopted_at)",
    "CREATE INDEX research_knowledge_adoptions_name"
    " ON research_knowledge_adoptions (kind, name, version, adopted_at)",
)

#: schema 17：原生页面对象引用（工单 01，ADR 0002）。
#:
#: 引用在插入页面时固定，先于原生消息存在：`ref_id` 由 Core 分配，`digest` 是
#: (object, conditions, label) 的规范内容摘要，同一会话内相同内容复用同一条引用。
#: 绑定把引用挂到原生消息上，按 `(session_id, native_message_id, ref_id)` 唯一：
#: 用户编辑、排队与重启后同一条正文仍解析回同一条引用，重复绑定不重复插入。
_SCHEMA_V17 = (
    """
    CREATE TABLE collab_references (
      ref_id          TEXT PRIMARY KEY,
      session_id      TEXT NOT NULL,
      object_kind     TEXT NOT NULL,
      object_id       TEXT NOT NULL,
      object_json     TEXT NOT NULL,
      conditions_json TEXT NOT NULL,
      label           TEXT NOT NULL,
      digest          TEXT NOT NULL,
      created_at      TEXT NOT NULL,
      UNIQUE (session_id, digest),
      FOREIGN KEY (session_id) REFERENCES collab_sessions (session_id)
    )
    """,
    "CREATE INDEX collab_references_session ON collab_references (session_id, created_at)",
    """
    CREATE TABLE collab_reference_bindings (
      binding_id        TEXT PRIMARY KEY,
      session_id        TEXT NOT NULL,
      native_message_id TEXT NOT NULL,
      ref_id            TEXT NOT NULL,
      bound_at          TEXT NOT NULL,
      UNIQUE (session_id, native_message_id, ref_id),
      FOREIGN KEY (session_id) REFERENCES collab_sessions (session_id),
      FOREIGN KEY (ref_id) REFERENCES collab_references (ref_id)
    )
    """,
    "CREATE INDEX collab_reference_bindings_message"
    " ON collab_reference_bindings (session_id, native_message_id)",
)

#: schema 18：组内星标（ADR 0005）与监控规则、评估发布、周期复盘（ADR 0004）。
#:
#: 星标保存在实际观察关系 `(group_id, security_id)` 上：移出组即随关系消失，
#: 重新加入是一条新关系并默认普通观察；`observation_star_events` 保留每次变更
#: 的前后值，供回执与追溯。监控按「规则版本 + 对象范围 + 评估区间 + 实际数据摘要」
#: 识别一次评估：`monitor_evaluations` 只增不改，同一 `(rule_key, target_date)`
#: 发布新结果时把旧发布标为 `superseded`；`monitor_results` 保存每个主体实际采用
#: 的测量值、阈值与覆盖；`monitor_group_scopes` 固定 R6 首次采用的成员范围；
#: `monitor_reviews` 只保存当次采用的结果 ID，后续补数/新版本不改变已留存复盘。
_SCHEMA_V18 = (
    "ALTER TABLE observation_memberships ADD COLUMN starred INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE observation_memberships ADD COLUMN star_reason TEXT",
    """
    CREATE TABLE IF NOT EXISTS observation_star_events (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id        TEXT NOT NULL,
      security_id     TEXT NOT NULL,
      starred         INTEGER NOT NULL,
      reason          TEXT,
      before_starred  INTEGER NOT NULL DEFAULT 0,
      before_reason   TEXT,
      acted_at        TEXT NOT NULL,
      actor_id        TEXT NOT NULL DEFAULT '',
      request_id      TEXT NOT NULL DEFAULT ''
    )
    """,
    "CREATE INDEX IF NOT EXISTS observation_star_events_relation"
    " ON observation_star_events (group_id, security_id, id)",
    """
    CREATE TABLE IF NOT EXISTS monitor_rules (
      rule_key       TEXT PRIMARY KEY,
      latest_version INTEGER NOT NULL,
      enabled        INTEGER NOT NULL DEFAULT 1,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS monitor_rule_versions (
      rule_key    TEXT NOT NULL,
      version     INTEGER NOT NULL,
      enabled     INTEGER NOT NULL,
      params_json TEXT NOT NULL,
      scope_json  TEXT NOT NULL,
      note        TEXT,
      actor_id    TEXT NOT NULL DEFAULT '',
      request_id  TEXT NOT NULL UNIQUE,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (rule_key, version)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS monitor_runs (
      run_id            TEXT PRIMARY KEY,
      trigger           TEXT NOT NULL,
      status            TEXT NOT NULL,
      phase             TEXT NOT NULL,
      target_dates_json TEXT NOT NULL,
      rule_keys_json    TEXT NOT NULL,
      market_signature  TEXT,
      message           TEXT,
      started_at        TEXT NOT NULL,
      finished_at       TEXT,
      elapsed_ms        INTEGER
    )
    """,
    "CREATE INDEX IF NOT EXISTS monitor_runs_started ON monitor_runs (started_at DESC)",
    """
    CREATE TABLE IF NOT EXISTS monitor_evaluations (
      evaluation_id  TEXT PRIMARY KEY,
      run_id         TEXT,
      rule_key       TEXT NOT NULL,
      rule_version   INTEGER NOT NULL,
      target_date    TEXT NOT NULL,
      scope_digest   TEXT NOT NULL,
      input_digest   TEXT NOT NULL,
      identity       TEXT NOT NULL UNIQUE,
      interval_start TEXT,
      interval_end   TEXT,
      scope_json     TEXT NOT NULL DEFAULT '{}',
      coverage_json  TEXT NOT NULL DEFAULT '{}',
      summary_json   TEXT NOT NULL DEFAULT '{}',
      status         TEXT NOT NULL,
      superseded_by  TEXT,
      created_at     TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS monitor_evaluations_date"
    " ON monitor_evaluations (target_date DESC, rule_key)",
    "CREATE INDEX IF NOT EXISTS monitor_evaluations_latest"
    " ON monitor_evaluations (rule_key, target_date, created_at DESC)",
    """
    CREATE TABLE IF NOT EXISTS monitor_results (
      evaluation_id    TEXT NOT NULL,
      position         INTEGER NOT NULL,
      subject_kind     TEXT NOT NULL,
      subject_id       TEXT NOT NULL,
      matched          INTEGER NOT NULL DEFAULT 0,
      direction        TEXT,
      measurements_json TEXT NOT NULL DEFAULT '{}',
      thresholds_json  TEXT NOT NULL DEFAULT '{}',
      coverage_json    TEXT NOT NULL DEFAULT '{}',
      reasons_json     TEXT NOT NULL DEFAULT '[]',
      data_status      TEXT NOT NULL,
      PRIMARY KEY (evaluation_id, subject_kind, subject_id)
    )
    """,
    "CREATE INDEX IF NOT EXISTS monitor_results_subject"
    " ON monitor_results (subject_kind, subject_id)",
    """
    CREATE TABLE IF NOT EXISTS monitor_group_scopes (
      rule_key   TEXT NOT NULL,
      target_date TEXT NOT NULL,
      group_id   TEXT NOT NULL,
      members_json TEXT NOT NULL,
      digest     TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (rule_key, target_date, group_id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS monitor_hit_views (
      target_date  TEXT NOT NULL,
      subject_kind TEXT NOT NULL,
      subject_id   TEXT NOT NULL,
      actor_id     TEXT NOT NULL DEFAULT '',
      viewed_at    TEXT NOT NULL,
      PRIMARY KEY (target_date, subject_kind, subject_id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS monitor_reviews (
      review_id      TEXT PRIMARY KEY,
      request_id     TEXT NOT NULL UNIQUE,
      actor_id       TEXT NOT NULL DEFAULT '',
      label          TEXT NOT NULL DEFAULT '',
      start_date     TEXT NOT NULL,
      end_date       TEXT NOT NULL,
      filters_json   TEXT NOT NULL DEFAULT '{}',
      summary_json   TEXT NOT NULL DEFAULT '{}',
      result_count   INTEGER NOT NULL DEFAULT 0,
      created_at     TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS monitor_reviews_created ON monitor_reviews (created_at DESC)",
    """
    CREATE TABLE IF NOT EXISTS monitor_review_results (
      review_id     TEXT NOT NULL,
      evaluation_id TEXT NOT NULL,
      subject_kind  TEXT NOT NULL,
      subject_id    TEXT NOT NULL,
      PRIMARY KEY (review_id, evaluation_id, subject_kind, subject_id)
    )
    """,
    "CREATE INDEX IF NOT EXISTS monitor_review_results_evaluation"
    " ON monitor_review_results (evaluation_id)",
)

#: schema 19：提示浏览的证据摘要（工单 03 第二轮评审）。
#:
#: 已浏览提示不能只看 `viewed_at`：同一天补数新增原因或方向变化后要重新变新。
#: 摘要只覆盖规则、方向与 reasons 集合，不含测量值；补数没改变证据时仍算已读。
#: 迁移只加一列，旧库的已浏览行为 NULL，读取时按「没有保存摘要」处理。
_SCHEMA_V19 = (
    "ALTER TABLE monitor_hit_views ADD COLUMN evidence_digest TEXT",
)

#: schema 20：评估最近一次核对时的行情签名（工单 03 第三轮评审）。
#:
#: 「这条评估还需要补评吗」必须看它自己最近一次核对过哪一轮行情：无关的手动
#: 轮次或失败轮次不能把仍待补的日期标成已处理；同一依据被重跑读回时也要更新
#: 这个签名，否则数据变化后会每轮都重复检查。
_SCHEMA_V20 = (
    "ALTER TABLE monitor_evaluations ADD COLUMN checked_signature TEXT",
)

#: Keep an accepted request's identity even if the worker stops before settlement.
_SCHEMA_V21 = (
    "ALTER TABLE monitor_runs ADD COLUMN request_id TEXT",
    "ALTER TABLE monitor_runs ADD COLUMN fingerprint TEXT",
    "CREATE INDEX IF NOT EXISTS monitor_runs_request_id ON monitor_runs(request_id)",
)

#: 观察关系事件、索引与历史覆盖表（schema v22 引入，v23 起幂等补建）。
_OBSERVATION_EVENT_SCHEMA = (
    """
    CREATE TABLE IF NOT EXISTS observation_membership_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id    TEXT NOT NULL,
      group_name  TEXT NOT NULL DEFAULT '',
      security_id TEXT NOT NULL,
      event       TEXT NOT NULL,
      reason      TEXT NOT NULL DEFAULT '',
      acted_at    TEXT NOT NULL,
      actor_id    TEXT NOT NULL DEFAULT '',
      request_id  TEXT NOT NULL DEFAULT ''
    )
    """,
    "CREATE INDEX IF NOT EXISTS observation_membership_events_acted"
    " ON observation_membership_events (acted_at, id)",
    "CREATE INDEX IF NOT EXISTS observation_membership_events_relation"
    " ON observation_membership_events (group_id, security_id, id)",
    """
    CREATE TABLE IF NOT EXISTS observation_event_coverage (
      id               INTEGER PRIMARY KEY CHECK (id = 1),
      legacy_gap_until TEXT NOT NULL
    )
    """,
)

#: 给「还没有任何加入事件」的现有关系补一条 legacy 加入事件。
#:
#: 去重必须匹配任意加入事件，不能只匹配 legacy：曾经有构建只看 legacy，结果给
#: 已由正常操作记录加入的关系又补了一条，升级后同一次加入会显示成两条明细。
_BACKFILL_LEGACY_JOINS = """
    INSERT INTO observation_membership_events
      (group_id, group_name, security_id, event, reason, acted_at, actor_id, request_id)
    SELECT m.group_id, COALESCE(g.name, ''), m.security_id, 'join', 'legacy', m.created_at, '', ''
    FROM observation_memberships m
    LEFT JOIN observation_groups g ON g.group_id = m.group_id
    WHERE NOT EXISTS (
      SELECT 1 FROM observation_membership_events e
      WHERE e.group_id = m.group_id AND e.security_id = m.security_id
        AND e.event = 'join'
    )
"""

#: 事件记录开始之前的观察历史无法从当前关系恢复：写入迁移时刻，统计把此前周期的
#: 加入/移出与期末成员标为未知，而不是把缺失的历史当成 0。
_INSERT_LEGACY_GAP = (
    "INSERT OR IGNORE INTO observation_event_coverage (id, legacy_gap_until)"
    " SELECT 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
)

#: 撤销 v23 对已有事件库的重复回填：同一关系同时有 legacy 与正常加入时，
#: 只保留正常事件（正常事件与关系加入时间相同；移出后再加入的正常事件更晚）。
#: 真正需要 legacy 基准的关系（先有旧关系、之后才移出/重加）不会命中。
_DEDUPE_V23_LEGACY_JOINS = """
    DELETE FROM observation_membership_events
    WHERE event = 'join' AND reason = 'legacy'
      AND EXISTS (
        SELECT 1 FROM observation_membership_events normal
        WHERE normal.group_id = observation_membership_events.group_id
          AND normal.security_id = observation_membership_events.security_id
          AND normal.event = 'join' AND normal.reason <> 'legacy'
          AND normal.acted_at = observation_membership_events.acted_at
      )
"""

#: 撤销 v23 误写的覆盖缺口：缺口时刻之前已有正常事件（说明事件记录早于缺口）、
#: 且现有关系都有加入事件时，历史本可核对，缺口是迁移自己写进去的。
#: v22 的正确缺口不会命中：事件从升级时刻才开始，缺口之前没有正常事件。
_DELETE_V23_SPURIOUS_GAP = """
    DELETE FROM observation_event_coverage
    WHERE id = 1
      AND EXISTS (
        SELECT 1 FROM observation_membership_events e
        WHERE e.reason <> 'legacy' AND e.acted_at <> ''
          AND e.acted_at < (SELECT legacy_gap_until FROM observation_event_coverage)
      )
      AND NOT EXISTS (
        SELECT 1 FROM observation_memberships m
        WHERE NOT EXISTS (
          SELECT 1 FROM observation_membership_events j
          WHERE j.group_id = m.group_id AND j.security_id = m.security_id
            AND j.event = 'join'
        )
      )
"""


#: schema 26：浏览位置按宿主 Profile 分别保存（工单 02）。
#:
#: 两个端共享业务事实，但各自的筛选、排序、浏览路径与当前位置必须互不覆盖。
#: 旧表单行 `classification_view` / `observation_view` 继续保留：某个 Profile
#: 第一次使用时从中复制初始位置（旧库的浏览状态就是两端首次位置），之后读写
#: 各自的 `*_views` 行。没有宿主上下文的老客户端/stdio 入口仍使用旧单行。
_SCHEMA_V26 = (
    """
    CREATE TABLE IF NOT EXISTS classification_views (
      viewer_key          TEXT PRIMARY KEY,
      filters_json        TEXT NOT NULL DEFAULT '{}',
      search              TEXT NOT NULL DEFAULT '',
      result              TEXT,
      sort_json           TEXT NOT NULL DEFAULT '{}',
      path_json           TEXT NOT NULL DEFAULT '[]',
      cursor              INTEGER NOT NULL DEFAULT -1,
      round_started_at    TEXT,
      navigation_revision INTEGER NOT NULL DEFAULT 0,
      updated_at          TEXT NOT NULL DEFAULT ''
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS observation_views (
      viewer_key          TEXT PRIMARY KEY,
      group_id            TEXT,
      sort                TEXT NOT NULL DEFAULT 'joined',
      current_security_id TEXT,
      navigation_revision INTEGER NOT NULL DEFAULT 0,
      updated_at          TEXT NOT NULL DEFAULT ''
    )
    """,
)

#: schema 27：协作的 Profile 归属、旧会话认领、原生挂起意图与连接身份。
#:
#: 协作记录原来只有原生 Session ID；两个 Profile 各自可能看到相同 ID 的会话。
#: `native_session_id` 保留宿主可见 ID，`session_id` 是 Core 内部键（冲突时带
#: Profile 后缀），子记录继续引用内部键。`profile_key` 为空表示旧包留下的未认领
#: 记录：能通过宿主核验原生会话的 Profile 认领一次后转为 owned。
#:
#: `native_hold_state` 区分「Core 已挂起/业务写入已受约束」与「所属端是否已经
#: 执行原生挂起」：任一端都可以发起挂起，只有会话所属端执行并回报实际结果。
#: `collab_connections` 让每条宿主连接有可恢复身份；断线后按该连接结算在途写入。
def _migrate_v27(conn: sqlite3.Connection, fresh: bool) -> None:
    """协作 Profile 归属与连接身份；人工构造的旧库可能缺协作表，按实际表补。"""
    if _table_exists(conn, "collab_sessions"):
        for column, definition in (
            ("native_session_id", "TEXT NOT NULL DEFAULT ''"),
            ("profile_key", "TEXT"),
            ("host_label", "TEXT"),
            ("claim_state", "TEXT NOT NULL DEFAULT 'unclaimed'"),
            ("native_hold_state", "TEXT NOT NULL DEFAULT 'none'"),
            ("native_hold_at", "TEXT"),
            ("native_hold_note", "TEXT"),
        ):
            _ensure_column(conn, "collab_sessions", column, definition)
        conn.execute(
            "UPDATE collab_sessions SET native_session_id = session_id"
            " WHERE native_session_id = ''"
        )
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS collab_sessions_owner_native"
            " ON collab_sessions (profile_key, native_session_id) WHERE profile_key IS NOT NULL"
        )
    if _table_exists(conn, "collab_writes"):
        _ensure_column(conn, "collab_writes", "connection_id", "TEXT")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS collab_connections (
          connection_id   TEXT PRIMARY KEY,
          profile_key     TEXT,
          host_label      TEXT,
          token           TEXT NOT NULL,
          state           TEXT NOT NULL,
          opened_at       TEXT NOT NULL,
          last_seen_at    TEXT NOT NULL,
          disconnected_at TEXT,
          settled_at      TEXT,
          resume_count    INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS collab_connections_profile"
        " ON collab_connections (profile_key, state)"
    )


def _migrate_v28(conn: sqlite3.Connection, fresh: bool) -> None:
    if not _table_exists(conn, "collab_sessions"):
        return
    _ensure_column(conn, "collab_sessions", "native_hold_intent_id", "TEXT")
    conn.execute(
        "UPDATE collab_sessions SET native_hold_intent_id = lower(hex(randomblob(16)))"
        " WHERE native_hold_state IN ('pending', 'release-pending') AND native_hold_intent_id IS NULL"
    )


def _ensure_column(
    conn: sqlite3.Connection, table: str, column: str, definition: str
) -> None:
    """只在列确实不存在时加列；其他迁移错误照常暴露。"""
    columns = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
    if column not in columns:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)
    ).fetchone()
    return row is not None


def _migrate_v29(conn: sqlite3.Connection, _fresh: bool) -> None:
    """清理旧草稿数据并建立待提交的问财来源表。"""
    conn.execute("DROP TABLE IF EXISTS import_drafts")
    conn.execute("DROP TABLE IF EXISTS import_handoffs")
    if _table_exists(conn, "receipts"):
        conn.execute(
            "DELETE FROM receipts WHERE command_name IN "
            "('import.draft.write', 'import.draft.handoff', 'import.draft.apply')"
        )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS import_pending_handoffs (
          staging_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          body TEXT NOT NULL,
          code_count INTEGER NOT NULL,
          received_at TEXT NOT NULL
        )"""
    )


def _migrate_v31(conn: sqlite3.Connection, fresh: bool) -> None:
    """候选工作队列（固定名单）与「已跳过」状态退役（Spec Q14、Q45）。

    浏览状态改为按 Profile 保存的固定名单：当前轮与上一轮快照、位置、查看标记一起
    存在 ``queue_json``。升级时**不带入**旧浏览路径、旧筛选和全局查看标记：首次进入
    按默认条件生成最新工作队列。旧「已跳过」按是否仍有观察关系一次性转换为
    「已观察」或「暂不关注」；既往处理记录保留原文，所以这里不改 candidate_history。
    """
    for table in ("classification_view", "classification_views"):
        if _table_exists(conn, table):
            _ensure_column(conn, table, "queue_json", "TEXT NOT NULL DEFAULT ''")
            conn.execute(
                f"UPDATE {table} SET filters_json = '{{}}', search = '', result = NULL,"
                " sort_json = '{}', path_json = '[]', cursor = -1, round_started_at = NULL,"
                " queue_json = ''"
            )
    if _table_exists(conn, "candidates"):
        conn.execute(
            """
            UPDATE candidates SET state = CASE
              WHEN EXISTS (
                SELECT 1 FROM observation_memberships m WHERE m.security_id = candidates.security_id
              ) THEN 'observed' ELSE 'dismissed' END
            WHERE state = 'skipped'
            """
        )
        conn.execute("UPDATE candidates SET viewed_at = NULL")


#: schema 32：观察位置按范围（各组与「全部观察证券」）分别保存（工单 02：Q38–Q40）。
#:
#: schema 26 起观察浏览位置按宿主 Profile 各存一行，但排序和当前证券在 Profile 内是
#: 共享的：切组后新组沿用上一组的排序和证券，无法满足「每个范围各自记住排序与最后
#: 查看的证券」。新表按 `(viewer_key, scope_key)` 保存，`scope_key` 是组标识、空串
#: 表示全部观察证券；删除组时同时删掉该范围的行。迁移把旧行的当前组复制成一条范围
#: 记录，`observation_views` 只保留当前组与导航版本，两端各自的位置仍互不覆盖。
def _copy_scope_view(
    conn: sqlite3.Connection,
    viewer_key: str,
    group_id: str | None,
    sort: str,
    current_security_id: str | None,
    updated_at: str,
) -> None:
    conn.execute(
        "INSERT OR IGNORE INTO observation_scope_views"
        " (viewer_key, scope_key, sort, current_security_id, updated_at)"
        " VALUES (?, ?, ?, ?, ?)",
        (viewer_key, group_id or "", sort, current_security_id, updated_at),
    )


def _migrate_v32(conn: sqlite3.Connection, _fresh: bool) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS observation_scope_views (
          viewer_key          TEXT NOT NULL,
          scope_key           TEXT NOT NULL,
          sort                TEXT NOT NULL DEFAULT 'joined',
          current_security_id TEXT,
          updated_at          TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (viewer_key, scope_key)
        )
        """
    )
    has_viewers = _table_exists(conn, "observation_views")
    if _table_exists(conn, "observation_view"):
        legacy = conn.execute(
            "SELECT group_id, sort, current_security_id, navigation_revision, updated_at"
            " FROM observation_view WHERE id = 1"
        ).fetchone()
        if legacy is not None:
            if has_viewers:
                # 旧单行作为没有宿主 Profile 时的初始位置；范围行由下面的统一复制补齐。
                conn.execute(
                    "INSERT OR IGNORE INTO observation_views"
                    " (viewer_key, group_id, sort, current_security_id, navigation_revision, updated_at)"
                    " VALUES ('', ?, ?, ?, ?, ?)",
                    tuple(legacy),
                )
            else:
                _copy_scope_view(conn, "", legacy["group_id"], legacy["sort"],
                                 legacy["current_security_id"], legacy["updated_at"])
    if not has_viewers:
        return
    for row in conn.execute(
        "SELECT viewer_key, group_id, sort, current_security_id, updated_at FROM observation_views"
    ).fetchall():
        _copy_scope_view(conn, row["viewer_key"], row["group_id"], row["sort"],
                         row["current_security_id"], row["updated_at"])


#: schema 22：观察关系加入/移出事件（业务统计的期末回放依据，工单 04）。
#:
#: `observation_memberships` 只保留当前关系，移出即删除；业务统计要按周期回放
#: 「期末仍在组内」的历史成员，因此每次加入/移出都追加一条事件（只增不改）。
#: 迁移回填现有关系的加入时间；旧关系没有加入时间时 `acted_at` 留空，统计把它
#: 当作「起点未知但当前仍在组内」，不会把它算进某个具体周期的新增。
#:
#: 已存在的库在升级前可能删过关系（移出/删组），删掉的历史没有事件可回填；即使
#: 当前既无关系也无自建组，也无法证明历史为零。因此只要是升级既有库，就写入本次
#: 迁移时刻作为缺口，统计把此前周期标为未知。全新库没有更早的业务，不写这一行。
def _migrate_v22(conn: sqlite3.Connection, fresh: bool) -> None:
    for statement in _OBSERVATION_EVENT_SCHEMA:
        conn.execute(statement)
    conn.execute(_BACKFILL_LEGACY_JOINS)
    if not fresh:
        conn.execute(_INSERT_LEGACY_GAP)


#: schema 23：修复「数据库已是 v22 但缺少观察事件覆盖表」的升级路径。
#:
#: v22 的早期构建已把两张事件表与 schema 版本推进到 22，之后才加入覆盖表；这些库
#: 再次启动时 v22 迁移不会重跑。v23 只补建缺的部分：覆盖表已经存在时保持 v22 的
#: 判断不动，不按当前关系重新写缺口（否则会把事件记录完整的库误标成未知）；覆盖表
#: 缺失时，只有确实存在「没有加入事件」的关系或旧回填行才补回填与缺口。
def _migrate_v23(conn: sqlite3.Connection, fresh: bool) -> None:
    has_coverage = _table_exists(conn, "observation_event_coverage")
    for statement in _OBSERVATION_EVENT_SCHEMA:
        conn.execute(statement)
    if has_coverage:
        return
    missing = conn.execute(
        "SELECT COUNT(*) AS total FROM observation_memberships m"
        " WHERE NOT EXISTS ("
        "   SELECT 1 FROM observation_membership_events e"
        "   WHERE e.group_id = m.group_id AND e.security_id = m.security_id"
        "     AND e.event = 'join'"
        " )"
    ).fetchone()["total"]
    legacy = conn.execute(
        "SELECT COUNT(*) AS total FROM observation_membership_events"
        " WHERE event = 'join' AND reason = 'legacy'"
    ).fetchone()["total"]
    if not missing and not legacy:
        return
    conn.execute(_BACKFILL_LEGACY_JOINS)
    conn.execute(_INSERT_LEGACY_GAP)


#: schema 24：撤销 v23 已经落库的两类历史改写（工单 04 评审）。
#:
#: v23 曾给已有正常加入事件的关系再补一条 legacy，也曾在完整库上按当前关系写缺口。
#: 这两件事都可以用事件自己证明：同期正常加入存在时 legacy 是重复；缺口之前已有
#: 正常事件且现有关系都有加入事件时，缺口是迁移自己写进去的。修复只清理这两类
#: 可证明的行，正常操作产生的加入/移出事件与 v22 的正确缺口都保留。
def _migrate_v24(conn: sqlite3.Connection, fresh: bool) -> None:
    for statement in _OBSERVATION_EVENT_SCHEMA:
        conn.execute(statement)
    conn.execute(_DEDUPE_V23_LEGACY_JOINS)
    conn.execute(_DELETE_V23_SPURIOUS_GAP)


def _migrate_v25(conn: sqlite3.Connection, fresh: bool) -> None:
    """用仍存的回执与旧关系识别早期 v22 库未记录的历史。"""
    if fresh:
        return
    receipts = conn.execute(
        """
        WITH event_counts AS (
          SELECT request_id, COUNT(*) AS total
          FROM observation_membership_events WHERE request_id <> ''
          GROUP BY request_id
        )
        SELECT r.command_name, r.created_at, r.result_json, COALESCE(e.total, 0) AS total
        FROM receipts r LEFT JOIN event_counts e ON r.request_id = e.request_id
        WHERE r.status = 'committed'
          AND r.command_name IN ('observation.leave', 'observation.membership.save',
                                 'observation.group.delete')
        ORDER BY r.created_at DESC
        """
    ) if _table_exists(conn, "receipts") else ()
    legacy = conn.execute(
        "SELECT MAX(acted_at) FROM observation_membership_events"
        " WHERE event = 'join' AND reason = 'legacy'"
    ).fetchone()[0]
    missing_at = None
    for receipt in receipts:
        result = json.loads(receipt["result_json"])
        command = receipt["command_name"]
        if command == "observation.leave":
            expected = 1  # 成功的移出至少删除了一段关系。
        elif command == "observation.group.delete":
            expected = len(result.get("affectedSecurityIds", []))
        else:
            expected = len(result.get("addedGroupIds", [])) + len(result.get("removedGroupIds", []))
        if receipt["total"] < expected:
            missing_at = receipt["created_at"]
            break
    if legacy is None and missing_at is None:
        return
    cutoff = max(legacy or "", missing_at or "")
    current = conn.execute(
        "SELECT legacy_gap_until FROM observation_event_coverage WHERE id = 1"
    ).fetchone()
    if current is not None and current[0] > cutoff:
        return
    # 初版 v22 未记录事件覆盖的启用时刻。从有事件可核对的那一刻起统计，
    # 并保留更早期间未知。只有回填记录时，以本次迁移建立覆盖。
    conn.execute(
        """
        INSERT INTO observation_event_coverage (id, legacy_gap_until)
        SELECT 1, COALESCE(MIN(acted_at), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        FROM observation_membership_events
        WHERE request_id <> '' AND acted_at > ?
        ON CONFLICT(id) DO UPDATE SET legacy_gap_until = excluded.legacy_gap_until
        """,
        (cutoff,),
    )

#: 回退版本号重放迁移时只允许忽略这些已知的重复列；其它重复列错误必须暴露。
_DUPLICATE_COLUMN_REPLAY: dict[int, frozenset[str]] = {
    18: frozenset(
        {
            "ALTER TABLE observation_memberships ADD COLUMN starred INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE observation_memberships ADD COLUMN star_reason TEXT",
        }
    ),
    19: frozenset({_SCHEMA_V19[0]}),
    20: frozenset({_SCHEMA_V20[0]}),
    21: frozenset(_SCHEMA_V21[:2]),
}

#: 每个版本号对应把库从 `版本号 - 1` 推进到 `版本号` 的步骤：多数是 SQL 列表，
#: 需要看「是新库还是既有库」或做条件修复的版本用函数（第一个参数是连接，第二个
#: 参数表示本次迁移是否在新建数据库上执行）。
Migration = tuple[str, ...] | Callable[[sqlite3.Connection, bool], None]

def _migrate_v34(conn: sqlite3.Connection, _fresh: bool) -> None:
    # 独占升级事务已排空旧写事务。无领域回执的登记不能触发重发。
    if _table_exists(conn, "collab_writes") and _table_exists(conn, "receipts"):
        conn.execute("""UPDATE collab_writes SET state=CASE WHEN EXISTS
            (SELECT 1 FROM receipts r WHERE r.request_id=collab_writes.request_id
             AND r.command_name NOT LIKE 'collaboration.%' AND r.status='committed')
            THEN 'committed' ELSE 'failed' END WHERE state='inflight'""")
    for table in ("collab_conflicts", "collab_writes", "collab_reference_bindings",
                  "collab_references", "collab_inputs", "collab_deliveries", "collab_connections",
                  "collab_sessions"):
        if _table_exists(conn, table) and conn.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone():
            conn.execute(f"DELETE FROM {table}")
    if _table_exists(conn, "receipts"):
        conn.execute("DELETE FROM receipts WHERE command_name LIKE 'collaboration.%'")
    conn.execute("DROP TABLE IF EXISTS collab_inputs")
    conn.execute("DROP TABLE IF EXISTS collab_deliveries")


def _migrate_v36(conn: sqlite3.Connection, fresh: bool) -> None:
    """清除旧星标理由，保留关系、事件、原请求身份及可撤销的星标状态。"""
    if fresh:
        return
    if _table_exists(conn, "observation_memberships"):
        conn.execute("UPDATE observation_memberships SET star_reason=NULL WHERE star_reason IS NOT NULL")
    if _table_exists(conn, "observation_star_events"):
        conn.execute("UPDATE observation_star_events SET reason=NULL, before_reason=NULL"
                     " WHERE reason IS NOT NULL OR before_reason IS NOT NULL")

    # 保留快照的列形状，以便撤销时能与当前成员逐字段比较。不要动其他业务的 reason。
    def clean(item: dict) -> dict:
        nonlocal changed
        fields = ["star_reason", "starReason", "removedReason"]
        if "starred" in item or item.get("action") == "star":
            fields.append("reason")
        for key in fields:
            if item.get(key) is not None:
                item[key] = None
                changed = True
        if "stars" in item and isinstance(item.get("reasons"), int) and item["reasons"]:
            item["reasons"] = 0
            changed = True
        return item

    for table, column in (("receipts", "result_json"), ("business_plans", "data"),
                          ("collab_conflicts", "human_input_json")):
        if not _table_exists(conn, table):
            continue
        rows = conn.execute(f"SELECT rowid, {column} FROM {table} WHERE {column} LIKE '%reason%'")
        for rowid, raw in rows:
            changed = False
            data = json.loads(raw, object_hook=clean)
            if changed:
                conn.execute(f"UPDATE {table} SET {column}=? WHERE rowid=?",
                             (json.dumps(data, ensure_ascii=False, separators=(",", ":")), rowid))


def _migrate_v37(conn: sqlite3.Connection, fresh: bool) -> None:
    # v36 的旧客户端仍可能通过未变化动作和冲突快照留下星标理由。
    _migrate_v36(conn, fresh)
    if _table_exists(conn, "observation_membership_events"):
        conn.execute("CREATE INDEX IF NOT EXISTS observation_membership_events_security"
                     " ON observation_membership_events (security_id, acted_at, id)")


def _shared_import_window(conn, fresh):
    if fresh:
        return
    from datetime import datetime
    from . import policies

    # 保留旧判定日的逐榜期限，从升级次日起使用共享范围。
    policies.schedule_scope(conn, policies.get(conn, "tracking"), datetime.now(policies.BEIJING))


_MIGRATIONS: dict[int, Migration] = {
    2: ("ALTER TABLE receipts ADD COLUMN fingerprint TEXT NOT NULL DEFAULT ''",),
    3: _SCHEMA_V3,
    4: _SCHEMA_V4,
    5: _SCHEMA_V5,
    6: _SCHEMA_V6,
    7: _SCHEMA_V7,
    8: _SCHEMA_V8,
    9: _SCHEMA_V9,
    10: _SCHEMA_V10,
    11: _SCHEMA_V11,
    12: _SCHEMA_V12,
    13: _SCHEMA_V13,
    14: _SCHEMA_V14,
    15: _SCHEMA_V15,
    16: _SCHEMA_V16,
    17: _SCHEMA_V17,
    18: _SCHEMA_V18,
    19: _SCHEMA_V19,
    20: _SCHEMA_V20,
    21: _SCHEMA_V21,
    22: _migrate_v22,
    23: _migrate_v23,
    24: _migrate_v24,
    25: _migrate_v25,
    26: _SCHEMA_V26,
    27: _migrate_v27,
    28: _migrate_v28,
    29: _migrate_v29,
    30: (
        """CREATE TABLE IF NOT EXISTS security_lists (
          exchange    TEXT PRIMARY KEY,
          securities  TEXT NOT NULL DEFAULT '[]',
          checked_for TEXT,
          loaded_at   TEXT,
          attempted_at TEXT NOT NULL,
          source      TEXT NOT NULL,
          error       TEXT
        )""",
    ),
    31: _migrate_v31,
    32: _migrate_v32,
    33: (
        "CREATE TABLE IF NOT EXISTS business_modes(session_key TEXT PRIMARY KEY, mode TEXT NOT NULL)",
        "CREATE TABLE IF NOT EXISTS business_tasks(session_key TEXT, message TEXT, task TEXT, ceiling INTEGER,"
        " connection TEXT, started_at TEXT, active INTEGER, PRIMARY KEY(session_key,message))",
        "CREATE TABLE IF NOT EXISTS business_plans(plan_id TEXT PRIMARY KEY, session_key TEXT, data TEXT NOT NULL)",
        "CREATE INDEX IF NOT EXISTS business_session ON business_plans(session_key)",
    ),
    34: _migrate_v34,
    35: (
        "CREATE TABLE IF NOT EXISTS plugin_settings (id INTEGER PRIMARY KEY CHECK(id=1), "
        "fetch_on_import INTEGER NOT NULL CHECK(fetch_on_import IN (0,1)))",
    ),
    36: _migrate_v36,
    37: _migrate_v37,
    38: (
        """CREATE TABLE IF NOT EXISTS daily_evaluations (
            evaluation_id TEXT PRIMARY KEY, target_date TEXT NOT NULL, rule_key TEXT NOT NULL,
            published_at TEXT NOT NULL, definition TEXT NOT NULL)""",
        """CREATE TABLE IF NOT EXISTS daily_outcomes (
            evaluation_id TEXT NOT NULL REFERENCES daily_evaluations, security_id TEXT NOT NULL,
            outcome TEXT NOT NULL, PRIMARY KEY(evaluation_id, security_id))""",
        """CREATE TABLE IF NOT EXISTS daily_current (
            target_date TEXT NOT NULL, rule_key TEXT NOT NULL,
            evaluation_id TEXT NOT NULL REFERENCES daily_evaluations, PRIMARY KEY(target_date, rule_key))""",
    ),
    39: (
        """CREATE TABLE IF NOT EXISTS daily_versions(
             version INTEGER PRIMARY KEY, effective TEXT NOT NULL, config TEXT NOT NULL,
             diff TEXT NOT NULL, created_at TEXT NOT NULL, source TEXT NOT NULL, reason TEXT NOT NULL)""",
        """CREATE TABLE IF NOT EXISTS daily_work(
             id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)""",
        "CREATE INDEX IF NOT EXISTS daily_by_date ON daily_evaluations(target_date,rule_key)",
    ),
    # ADR 0009。只移除旧榜专表。共享回执、引用、观察关系与星标原样保留。
    40: (
        "DROP TABLE IF EXISTS monitor_review_results",
        "DROP TABLE IF EXISTS monitor_reviews",
        "DROP TABLE IF EXISTS monitor_hit_views",
        "DROP TABLE IF EXISTS monitor_group_scopes",
        "DROP TABLE IF EXISTS monitor_results",
        "DROP TABLE IF EXISTS monitor_evaluations",
        "DROP TABLE IF EXISTS monitor_runs",
        "DROP TABLE IF EXISTS monitor_rule_versions",
        "DROP TABLE IF EXISTS monitor_rules",
    ),
    41: (
        """CREATE TABLE IF NOT EXISTS indicator_versions(
            id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(id,version))""",
    ),
    42: (
        "CREATE TABLE IF NOT EXISTS plugin_policies(name TEXT PRIMARY KEY, body TEXT NOT NULL)",
    ),
    43: _shared_import_window,
    # 旧榜以原 rule_key 作为默认方案身份。首次编辑才追加版本，不改写任何发布。
    44: (
        """CREATE TABLE IF NOT EXISTS plan_versions(
            id TEXT NOT NULL, version INTEGER NOT NULL, effective TEXT NOT NULL,
            body TEXT NOT NULL, created_at TEXT NOT NULL, source TEXT NOT NULL,
            PRIMARY KEY(id,version))""",
        "CREATE TABLE IF NOT EXISTS hub_preferences(id TEXT PRIMARY KEY, body TEXT NOT NULL)",
        """CREATE TABLE IF NOT EXISTS track_triggers(
            plan_id TEXT NOT NULL, goal TEXT NOT NULL, security_id TEXT NOT NULL,
            day TEXT NOT NULL, evaluation_id TEXT NOT NULL, batch_id TEXT,
            PRIMARY KEY(plan_id, goal, security_id, day))""",
        """CREATE TABLE IF NOT EXISTS track_batches(
            id TEXT PRIMARY KEY, plan_id TEXT, start TEXT NOT NULL, body TEXT NOT NULL,
            automatic INTEGER NOT NULL, subscribed INTEGER NOT NULL, created_at TEXT NOT NULL)""",
        """CREATE TABLE IF NOT EXISTS track_steps(
            batch_id TEXT NOT NULL REFERENCES track_batches(id), security_id TEXT NOT NULL,
            day TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL,
            PRIMARY KEY(batch_id, security_id, day))""",
        "CREATE INDEX IF NOT EXISTS track_by_day ON track_steps(day,security_id)",
        """CREATE TABLE IF NOT EXISTS studio_versions(
            id TEXT NOT NULL, version INTEGER NOT NULL, kind TEXT NOT NULL,
            definition TEXT NOT NULL, report TEXT NOT NULL, created_at TEXT NOT NULL,
            PRIMARY KEY(id,version))""",
    ),
}


class StorageError(RuntimeError):
    """数据目录或 schema 层面的不可恢复错误。"""


class Storage:
    """一件 SQLite 文件的门面：迁移、回执读写、关闭。"""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._connection = sqlite3.connect(
            str(db_path), isolation_level=None, check_same_thread=False
        )
        self._connection.row_factory = sqlite3.Row
        # WAL 让读写不互相阻塞；synchronous=FULL 让已提交的回执在断电后仍可读。
        self._connection.execute("PRAGMA journal_mode=WAL")
        self._connection.execute("PRAGMA foreign_keys=ON")
        self._connection.execute("PRAGMA synchronous=FULL")
        self._connection.execute("PRAGMA busy_timeout=5000")
        self.schema_version = 0
        self._savepoint_seq = 0

    @property
    def connection(self) -> sqlite3.Connection:
        """只读查询用的连接；写操作一律走 `transaction()`。"""
        return self._connection

    def connect_worker(self) -> sqlite3.Connection:
        """后台线程专用连接：与主连接独立，但沿用同一 WAL/外键/等待策略。

        行情更新在后台线程里逐股短事务发布，不能和 worker 主线程共用同一条
        `BEGIN` 连接；两条连接由 SQLite 的 WAL 与 busy_timeout 协调。
        """
        connection = sqlite3.connect(
            str(self.db_path), isolation_level=None, check_same_thread=False
        )
        connection.row_factory = sqlite3.Row
        # 先设等待时间，再切 WAL：并发打开读连接时不会因短暂锁竞争直接失败。
        connection.execute("PRAGMA busy_timeout=5000")
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA synchronous=FULL")
        return connection

    @contextmanager
    def transaction(self, *, read_only: bool = False) -> Iterator[sqlite3.Connection]:
        """短事务；读投影用同一个快照，写事务提前取得写锁。

        已有事务时改用 SAVEPOINT：协作收尾要把人工命令的回执/事实与冲突状态放进
        同一个提交，命令实现内部的短事务只是嵌套保存点，失败时只回滚这一段。
        """
        if self._connection.in_transaction:
            self._savepoint_seq += 1
            name = f"ds_sp_{self._savepoint_seq}"
            self._connection.execute(f"SAVEPOINT {name}")
            try:
                yield self._connection
                self._connection.execute(f"RELEASE {name}")
            except BaseException:
                self._connection.execute(f"ROLLBACK TO {name}")
                self._connection.execute(f"RELEASE {name}")
                raise
            return
        self._connection.execute("BEGIN" if read_only else "BEGIN IMMEDIATE")
        try:
            yield self._connection
            self._connection.execute("COMMIT")
        except BaseException:
            if self._connection.in_transaction:
                self._connection.execute("ROLLBACK")
            raise

    def migrate(self) -> int:
        """把 schema 推进到 SCHEMA_VERSION 并返回当前版本。

        版本只许单调前进：库里的版本高于本进程支持的版本时直接失败，
        避免旧代码写坏新库。
        """
        with self.transaction() as conn:
            conn.execute("CREATE TABLE IF NOT EXISTS schema_meta (version INTEGER NOT NULL)")
            row = conn.execute("SELECT version FROM schema_meta").fetchone()
            fresh = row is None
            if fresh:
                for statement in _SCHEMA_V1:
                    conn.execute(statement)
                version = 1
                conn.execute("INSERT INTO schema_meta (version) VALUES (?)", (version,))
            else:
                version = int(row["version"])
                if version > SCHEMA_VERSION:
                    raise StorageError(
                        f"数据库 schema 版本 {version} 高于本插件支持的 {SCHEMA_VERSION}；"
                        "请升级插件，或为当前版本配置独立数据目录"
                    )
            while version < SCHEMA_VERSION:
                target = version + 1
                steps = _MIGRATIONS.get(target, ())
                if callable(steps):
                    steps(conn, fresh)
                else:
                    for statement in steps:
                        try:
                            conn.execute(statement)
                        except sqlite3.OperationalError as error:
                            # 测试与恢复会从新库回退版本号重放迁移；只有已知的加列语句
                            # 在列已存在时可以跳过，其他重复列/表错误照常暴露。
                            if (
                                statement in _DUPLICATE_COLUMN_REPLAY.get(target, frozenset())
                                and "duplicate column name" in str(error)
                            ):
                                continue
                            raise
                conn.execute("UPDATE schema_meta SET version = ?", (target,))
                version = target
            self.schema_version = version
            return version

    def record_receipt(
        self,
        *,
        request_id: str,
        command_name: str,
        actor_id: str,
        status: str,
        created_at: str,
        fingerprint: str,
        result: dict[str, Any],
    ) -> tuple[dict[str, Any], bool]:
        """单独事务写入一条回执；返回 (行, 是否本次插入)。

        导入等需要"回执与最后一批业务事实同一事务"的命令用 `record_receipt_in`。
        """
        with self.transaction() as conn:
            inserted = self.record_receipt_in(
                conn,
                request_id=request_id,
                command_name=command_name,
                actor_id=actor_id,
                status=status,
                created_at=created_at,
                fingerprint=fingerprint,
                result=result,
            )
        row = self.get_receipt(request_id)
        if row is None:
            raise StorageError(f"回执 {request_id!r} 写入后无法读回")
        return row, inserted

    @staticmethod
    def record_receipt_in(
        conn: sqlite3.Connection,
        *,
        request_id: str,
        command_name: str,
        actor_id: str,
        status: str,
        created_at: str,
        fingerprint: str,
        result: dict[str, Any],
    ) -> bool:
        """在调用方的事务里写回执；返回是否本次插入（既有回执不覆盖）。"""
        payload = json.dumps(result, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        cursor = conn.execute(
            "INSERT OR IGNORE INTO receipts"
            " (request_id, command_name, actor_id, status, created_at, fingerprint, result_json)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (request_id, command_name, actor_id, status, created_at, fingerprint, payload),
        )
        return cursor.rowcount == 1

    def get_receipt(self, request_id: str) -> dict[str, Any] | None:
        """按 requestId 读回回执（含已解析的 result 与请求指纹）。"""
        row = self._connection.execute(
            "SELECT request_id, command_name, actor_id, status, created_at, fingerprint, result_json"
            " FROM receipts WHERE request_id = ?",
            (request_id,),
        ).fetchone()
        if row is None:
            return None
        return {
            "requestId": row["request_id"],
            "commandName": row["command_name"],
            "actorId": row["actor_id"],
            "status": row["status"],
            "createdAt": row["created_at"],
            "fingerprint": row["fingerprint"],
            "result": json.loads(row["result_json"]),
        }

    def count_receipts(self) -> int:
        """已提交的回执总数，供状态页显示。"""
        row = self._connection.execute("SELECT COUNT(*) AS total FROM receipts").fetchone()
        return int(row["total"])

    def research_receipts(self, payload: dict[str, Any]) -> dict[str, Any]:
        """查阅实际提交的规则、组内星标和候选归类回执。"""
        before = payload.get("before")
        before = before if type(before) is int and 0 < before < 2**63 else None
        query = str(payload.get("query", "")).strip()[:120]
        rows = self._connection.execute(
            """
            SELECT rowid, request_id, command_name, actor_id, status, created_at, result_json
            FROM receipts
            WHERE command_name IN ('monitoring.rule.update', 'candidate.act', 'observation.star.set',
                                   'observation.observe', 'observation.skip', 'observation.leave',
                                   'observation.membership.save')
              AND status = 'committed' AND (? IS NULL OR rowid < ?)
              AND (? = '' OR instr(lower(result_json), lower(?)) > 0
                   OR instr(lower(actor_id), lower(?)) > 0)
            ORDER BY rowid DESC LIMIT 21
            """,
            (before, before, query, query, query),
        ).fetchall()
        items = []
        for row in rows[:20]:
            changes = self._connection.execute(
                """SELECT candidate_id, from_state, to_state FROM candidate_history
                WHERE request_id = ? ORDER BY id""",
                (row["request_id"],),
            ).fetchall()
            items.append({
                "requestId": row["request_id"], "commandName": row["command_name"],
                "actorId": row["actor_id"], "status": row["status"], "createdAt": row["created_at"],
                "result": json.loads(row["result_json"]),
                "candidateChanges": [
                    {"candidateId": change["candidate_id"], "before": change["from_state"], "after": change["to_state"]}
                    for change in changes
                ],
            })
        return {"items": items, "nextBefore": rows[19]["rowid"] if len(rows) > 20 else None}

    def receipt_revision(self) -> str:
        """事实版本：`<回执数>:<最大 rowid>`。

        回执只增不改，纯读取与后台投影都不会推进它；工作台据此判断业务事实是否变化，
        不需要轮询整份协作投影或比较内容。删除回执（正常流程不会发生）也会被 rowid
        变化认出来，避免只数行数漏掉替换。
        """
        row = self._connection.execute(
            "SELECT COUNT(*) AS total, COALESCE(MAX(rowid), 0) AS latest FROM receipts"
        ).fetchone()
        return f"{int(row['total'])}:{int(row['latest'])}"

    def close(self) -> None:
        """收尾：先落 WAL 再关闭连接。"""
        try:
            self._connection.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.Error:
            pass
        self._connection.close()
