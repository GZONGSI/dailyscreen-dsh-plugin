"""领域 Core：只读查询、命令执行与回执的组合面。

这一层不碰 stdin/stdout，也不认识 HTTP：它只接收已经校验过的调用意图，
把业务事实写进 SQLite 并用回执回答"这件事到底有没有落库"。

时间由一个可替换的时钟提供：生产用北京时间系统时钟，测试可固定或拨快时钟
（跨日导入日的用例需要它），命令只在入口读一次时钟。
"""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

from . import protocol
from .classification.service import (
    public_browse_result,
    COMMAND_ACT as CANDIDATE_ACT,
    COMMAND_CLEANUP as CANDIDATE_CLEANUP,
    COMMAND_FILTER as CANDIDATE_FILTER,
    COMMAND_NAVIGATE as CANDIDATE_NAVIGATE,
    COMMAND_RESTART as CANDIDATE_RESTART,
    COMMAND_VIEW as CANDIDATE_VIEW,
    READ_CLEANUP_POOL as CANDIDATE_CLEANUP_POOL,
    ClassificationService,
)
from .collaboration.service import (
    COMMAND_CHILD_REGISTER as COLLAB_CHILD_REGISTER,
    COMMAND_CONFLICT_CHOOSE as COLLAB_CONFLICT_CHOOSE,
    COMMAND_CONFLICT_COMMIT as COLLAB_CONFLICT_COMMIT,
    COMMAND_DELIVER as COLLAB_DELIVER,
    COMMAND_HOLD as COLLAB_HOLD,
    COMMAND_INPUT_BIND as COLLAB_INPUT_BIND,
    COMMAND_REFERENCE_BIND as COLLAB_REFERENCE_BIND,
    COMMAND_REFERENCE_FIX as COLLAB_REFERENCE_FIX,
    COMMAND_RESUME as COLLAB_RESUME,
    COMMAND_WRITE_BEGIN as COLLAB_WRITE_BEGIN,
    COMMAND_WRITE_SETTLE as COLLAB_WRITE_SETTLE,
    HUMAN_WRITE_COMMANDS as COLLAB_HUMAN_WRITE_COMMANDS,
    READ_CONFLICTS as COLLAB_READ_CONFLICTS,
    READ_CONTEXT as COLLAB_READ_CONTEXT,
    READ_INPUT as COLLAB_READ_INPUT,
    READ_OVERVIEW as COLLAB_READ_OVERVIEW,
    READ_SESSION as COLLAB_READ_SESSION,
    CollaborationService,
)
from .domain import DomainError, request_fingerprint
from .imports.drafts import (
    COMMAND_APPLY as DRAFT_APPLY,
    COMMAND_HANDOFF as DRAFT_HANDOFF,
    COMMAND_WRITE as DRAFT_WRITE,
    DraftService,
)
from .imports.service import (
    COMMAND_NAME as IMPORT_SUBMIT,
    RESOLVE_COMMAND as IMPORT_RESOLVE,
    RETRY_COMMAND as IMPORT_RETRY,
    ImportService,
    public_import_result,
)
from .notes.service import (
    COMMAND_CREATE as NOTE_CREATE,
    COMMAND_DELETE as NOTE_DELETE,
    COMMAND_UPDATE as NOTE_UPDATE,
    NoteService,
)
from .market import store as market_store
from .market.config import build_sources
from .market.service import (
    COMMAND_CANCEL as MARKET_CANCEL,
    COMMAND_REFRESH as MARKET_REFRESH,
    MarketService,
    READ_ANALYSIS as MARKET_ANALYSIS,
    READ_SERIES as MARKET_SERIES,
    READ_STATUS as MARKET_STATUS,
    READ_STATISTICS as MARKET_STATISTICS,
    READ_UPDATE as MARKET_UPDATE,
)
from .monitoring.service import (
    COMMAND_HIT_VIEW as MONITOR_HIT_VIEW,
    COMMAND_REVIEW_SAVE as MONITOR_REVIEW_SAVE,
    COMMAND_RULE_UPDATE as MONITOR_RULE_UPDATE,
    COMMAND_RUN as MONITOR_RUN,
    READ_DATES as MONITOR_DATES,
    READ_HIT as MONITOR_HIT,
    READ_HITS as MONITOR_HITS,
    READ_REVIEW as MONITOR_REVIEW,
    READ_REVIEWS as MONITOR_REVIEWS,
    READ_RULES as MONITOR_RULES,
    READ_SIGNAL as MONITOR_SIGNAL,
    READ_STATUS as MONITOR_STATUS,
    MonitoringService,
)
from .observation.service import (
    public_view_position,
    COMMAND_FOCUS as OBSERVATION_FOCUS,
    COMMAND_GROUP_CREATE as OBSERVATION_GROUP_CREATE,
    COMMAND_GROUP_DELETE as OBSERVATION_GROUP_DELETE,
    COMMAND_GROUP_RENAME as OBSERVATION_GROUP_RENAME,
    COMMAND_LEAVE as OBSERVATION_LEAVE,
    COMMAND_MEMBERSHIP_SAVE as OBSERVATION_MEMBERSHIP_SAVE,
    COMMAND_OBSERVE as OBSERVATION_OBSERVE,
    COMMAND_SKIP as OBSERVATION_SKIP,
    COMMAND_STAR_SET as OBSERVATION_STAR_SET,
    COMMAND_UPDATE as OBSERVATION_UPDATE,
    ObservationService,
)
from .research.service import (
    COMMAND_ADOPT as RESEARCH_ADOPT,
    COMMAND_CAPTURE as RESEARCH_CAPTURE,
    COMMAND_FOLLOWUP as RESEARCH_FOLLOWUP,
    READ_ARTIFACT as RESEARCH_ARTIFACT,
    READ_ARTIFACTS as RESEARCH_ARTIFACTS,
    READ_COMPARE as RESEARCH_COMPARE,
    READ_SELECTION as RESEARCH_SELECTION,
    READ_SNAPSHOT as RESEARCH_SNAPSHOT,
    READ_SNAPSHOT_DATA as RESEARCH_SNAPSHOT_DATA,
    READ_SNAPSHOTS as RESEARCH_SNAPSHOTS,
    ResearchService,
)
from .research.knowledge import (
    COMMAND_ADOPT as KNOWLEDGE_ADOPT,
    COMMAND_CREATE as KNOWLEDGE_CREATE,
    COMMAND_DISABLE as KNOWLEDGE_DISABLE,
    COMMAND_REVISE as KNOWLEDGE_REVISE,
    READ_ITEM as KNOWLEDGE_ITEM,
    READ_LIST as KNOWLEDGE_LIST,
    KnowledgeService,
)
from .securities import SecurityCatalog
from .statistics.service import (
    READ_BUSINESS as STATS_BUSINESS,
    READ_CLASSIFICATION_ITEMS as STATS_CLASSIFICATION_ITEMS,
    READ_IMPORT_ITEMS as STATS_IMPORT_ITEMS,
    READ_OBSERVATION_ITEMS as STATS_OBSERVATION_ITEMS,
    StatisticsService,
)
from .storage import DB_FILENAME, Storage
from .timekit import beijing_now, utc_stamp

#: 冒烟命令的输入长度上限，避免把大段文本塞进一帧。
MAX_MESSAGE_CHARS = 2000

#: Research 的只读种类；读取实现集中在 `_read_research`，不让主分发表继续膨胀。
_RESEARCH_READ_KINDS = (
    RESEARCH_SNAPSHOTS,
    RESEARCH_SNAPSHOT,
    RESEARCH_SNAPSHOT_DATA,
    RESEARCH_ARTIFACTS,
    RESEARCH_ARTIFACT,
    RESEARCH_SELECTION,
    RESEARCH_COMPARE,
    KNOWLEDGE_LIST,
    KNOWLEDGE_ITEM,
)

#: 既有代码与测试使用 `CoreError` 这个名字；它是带错误码的业务异常。
CoreError = DomainError


@dataclass(frozen=True)
class CommandRequest:
    """一次命令调用的固定上下文：业务身份、操作者、本次读到的时刻与入参指纹。"""

    request_id: str
    actor_id: str
    now: datetime
    fingerprint: str
    actor: ActorContext


@dataclass(frozen=True)
class ActorContext:
    """一次调用的发起者。

    生产里由 Host 从真实调用填 `kind`/`sessionId`/`inputId`/`toolCallId`；兼容旧接线
    时只传一个操作者字符串，按人工处理（工作台写入）。Core 不接受模型自报身份。
    """

    actor_id: str
    kind: str
    session_id: str | None
    input_id: str | None
    tool_call_id: str | None


def _actor_context(raw: object) -> ActorContext:
    """把 Host 传入的 actor 解析成固定上下文；字符串保留为旧接口的人工身份。"""
    if isinstance(raw, str):
        return ActorContext(raw, "human", None, None, None)
    if not isinstance(raw, dict):
        raise CoreError(protocol.ERR_INVALID_INPUT, "actor 必须是对象或操作者字符串")
    actor_id = raw.get("id", raw.get("actorId", ""))
    if not isinstance(actor_id, str):
        raise CoreError(protocol.ERR_INVALID_INPUT, "actor.id 必须是字符串")
    kind = raw.get("kind")
    if kind not in ("human", "agent", "system"):
        # 旧 Host 只发 id：带 sessionId 的按 Agent，其余按工作台人工。
        kind = "agent" if raw.get("sessionId") else "human"
    return ActorContext(
        actor_id=actor_id,
        kind=str(kind),
        session_id=_optional_id(raw.get("sessionId")),
        input_id=_optional_id(raw.get("inputId")),
        tool_call_id=_optional_id(raw.get("toolCallId")),
    )


def _optional_id(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    return text or None


@dataclass(frozen=True)
class CommandSpec:
    """一条命令：处理函数，以及命中回执时由谁核对"是不是同一件事"。

    `identity` 为空时按通用入参指纹比较；导入要让"同内容换上传引用"读回同一份回执，
    因此由导入服务按受理摘要核对（它才知道每个来源的实际内容）。

    `deferred_receipt=True` 表示命令只把请求交给后台执行，回执由后台在业务事实
    结算时写入：入口不代写回执，也不把"已受理"伪造成"已提交"，同一 requestId
    重放会读到后台写入的最终结果。
    """

    handler: Callable[[CommandRequest, dict[str, Any]], dict[str, Any] | None]
    identity: Callable[[str, str, dict[str, Any]], None] | None = None
    deferred_receipt: bool = False


class Core:
    """一个数据目录一个 Core 实例，生命周期与 worker 进程相同。"""

    def __init__(
        self,
        data_dir: Path,
        *,
        clock: Callable[[], datetime] | None = None,
        catalog: SecurityCatalog | None = None,
        market_fixture: Path | None = None,
        market_auto: bool = False,
        market_run_inline: bool = False,
        market_fetch_on_import: bool = False,
        monitoring_auto: bool = True,
    ) -> None:
        self.data_dir = data_dir
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self._clock = clock if clock is not None else beijing_now
        self._market_fetch_on_import = market_fetch_on_import
        self.storage = Storage(data_dir / DB_FILENAME)
        self.schema_version = self.storage.migrate()
        # 证券名单是随包分发的只读参考数据；缺失时由准备状态给出原因，不静默降级。
        self.catalog = catalog if catalog is not None else SecurityCatalog.load()
        self.started_at = utc_stamp(self._clock())
        self.imports = ImportService(self.storage, self.catalog, data_dir)
        self.imports.prune()
        self.drafts = DraftService(self.storage)
        self.classification = ClassificationService(self.storage, self.catalog, clock=self._clock)
        self.notes = NoteService(self.storage, clock=self._clock)
        self.observation = ObservationService(
            self.storage, self.catalog, clock=self._clock
        )
        self.market = MarketService(
            self.storage,
            self.catalog,
            self._clock,
            data_dir=data_dir,
            sources=build_sources(data_dir, fixture=market_fixture),
            auto_enabled=market_auto,
            run_inline=market_run_inline,
        )
        self.market.start()
        self.monitoring = MonitoringService(
            self.storage, self.catalog, self.market, self._clock,
            auto_check=monitoring_auto,
        )
        # 业务统计只读取已保存的业务记录与操作回执，不参与任何写入或后台轮次。
        self.statistics = StatisticsService(self.storage, self.catalog, self._clock)
        # 行情轮次结束时唤醒监控检查到期/待补周期；监控自身不改变 Market 结果。
        self.market.set_update_listener(self.monitoring.request_check)
        self.monitoring.start()
        self.collaboration = CollaborationService(
            self.storage, clock=self._clock, run_command=self._run_command
        )
        # 重启核对：上次进程中断时留下的在途写入按真实回执结算（有回执=已提交，
        # 无回执=未提交），已提交的领域事实不会被回滚。
        self.collaboration.reconcile_writes()
        self.research = ResearchService(
            self.storage,
            self.catalog,
            self.market,
            self._clock,
            data_dir=data_dir,
            collaboration=self.collaboration,
        )
        self.knowledge = KnowledgeService(self.storage, self.research)
        # 成果的 methods[] 引用共享方法/知识时，由 Knowledge 核对实际采用记录。
        self.research.attach_knowledge(self.knowledge)
        # 重启核对：已发布但未登记的成果按文件摘要补登记并记回执；未发布文件清理；
        # 索引存在但文件丢失的版本标记为不可读，绝不当成成功结果。
        self.research_recovery = self.research.recover()
        if (
            self.research_recovery["recovered"]
            or self.research_recovery["abandoned"]
            or self.research_recovery["missing"]
            or self.research_recovery["stagedCleaned"]
            or self.research_recovery["snapshotsCleaned"]
        ):
            print(
                "[dailyscreen-core] 研究成果恢复："
                f"补登记 {len(self.research_recovery['recovered'])}，"
                f"清理 {len(self.research_recovery['abandoned'])}，"
                f"文件缺失 {len(self.research_recovery['missing'])}，"
                f"残留文件 {self.research_recovery['stagedCleaned'] + self.research_recovery['snapshotsCleaned']}",
                file=sys.stderr,
                flush=True,
            )
        self._commands: dict[str, CommandSpec] = {
            "smoke.echo": CommandSpec(handler=self._command_smoke_echo),
            IMPORT_SUBMIT: CommandSpec(
                handler=self._command_import_submit,
                identity=self.imports.verify_identity,
            ),
            IMPORT_RESOLVE: CommandSpec(handler=self._command_import_resolve),
            IMPORT_RETRY: CommandSpec(handler=self._command_import_retry),
            DRAFT_WRITE: CommandSpec(handler=self._command_draft_write),
            DRAFT_HANDOFF: CommandSpec(handler=self._command_draft_handoff),
            DRAFT_APPLY: CommandSpec(handler=self._command_draft_apply),
            CANDIDATE_ACT: CommandSpec(handler=self._command_candidate_act),
            CANDIDATE_NAVIGATE: CommandSpec(handler=self._command_candidate_navigate),
            CANDIDATE_VIEW: CommandSpec(handler=self._command_candidate_view),
            CANDIDATE_FILTER: CommandSpec(handler=self._command_candidate_filter),
            CANDIDATE_CLEANUP: CommandSpec(handler=self._command_candidate_cleanup),
            CANDIDATE_RESTART: CommandSpec(handler=self._command_candidate_restart),
            OBSERVATION_GROUP_CREATE: CommandSpec(handler=self._command_observation_group_create),
            OBSERVATION_GROUP_RENAME: CommandSpec(handler=self._command_observation_group_rename),
            OBSERVATION_GROUP_DELETE: CommandSpec(handler=self._command_observation_group_delete),
            OBSERVATION_MEMBERSHIP_SAVE: CommandSpec(handler=self._command_observation_membership_save),
            OBSERVATION_OBSERVE: CommandSpec(handler=self._command_observation_observe),
            OBSERVATION_SKIP: CommandSpec(handler=self._command_observation_skip),
            OBSERVATION_LEAVE: CommandSpec(handler=self._command_observation_leave),
            OBSERVATION_UPDATE: CommandSpec(handler=self._command_observation_update),
            OBSERVATION_FOCUS: CommandSpec(handler=self._command_observation_focus),
            OBSERVATION_STAR_SET: CommandSpec(handler=self._command_observation_star_set),
            NOTE_CREATE: CommandSpec(handler=self._command_note_create),
            NOTE_UPDATE: CommandSpec(handler=self._command_note_update),
            NOTE_DELETE: CommandSpec(handler=self._command_note_delete),
            MARKET_REFRESH: CommandSpec(handler=self._command_market_refresh),
            MARKET_CANCEL: CommandSpec(handler=self._command_market_cancel),
            RESEARCH_CAPTURE: CommandSpec(handler=self._command_research_capture),
            RESEARCH_ADOPT: CommandSpec(handler=self._command_research_adopt),
            RESEARCH_FOLLOWUP: CommandSpec(handler=self._command_research_followup),
            KNOWLEDGE_CREATE: CommandSpec(handler=self._command_knowledge_create),
            KNOWLEDGE_REVISE: CommandSpec(handler=self._command_knowledge_revise),
            KNOWLEDGE_DISABLE: CommandSpec(handler=self._command_knowledge_disable),
            KNOWLEDGE_ADOPT: CommandSpec(handler=self._command_knowledge_adopt),
            COLLAB_DELIVER: CommandSpec(handler=self._command_collaboration_deliver),
            COLLAB_INPUT_BIND: CommandSpec(handler=self._command_collaboration_input_bind),
            COLLAB_REFERENCE_FIX: CommandSpec(handler=self._command_collaboration_reference_fix),
            COLLAB_REFERENCE_BIND: CommandSpec(handler=self._command_collaboration_reference_bind),
            COLLAB_CHILD_REGISTER: CommandSpec(handler=self._command_collaboration_child_register),
            COLLAB_WRITE_BEGIN: CommandSpec(
                handler=self._command_collaboration_write_begin,
                identity=self.collaboration.verify_begin_identity,
            ),
            COLLAB_WRITE_SETTLE: CommandSpec(handler=self._command_collaboration_write_settle),
            COLLAB_HOLD: CommandSpec(handler=self._command_collaboration_hold),
            COLLAB_RESUME: CommandSpec(handler=self._command_collaboration_resume),
            COLLAB_CONFLICT_CHOOSE: CommandSpec(handler=self._command_collaboration_conflict_choose),
            COLLAB_CONFLICT_COMMIT: CommandSpec(handler=self._command_collaboration_conflict_commit),
            MONITOR_RUN: CommandSpec(
                handler=self._command_monitoring_run, deferred_receipt=True
            ),
            MONITOR_RULE_UPDATE: CommandSpec(handler=self._command_monitoring_rule_update),
            MONITOR_REVIEW_SAVE: CommandSpec(handler=self._command_monitoring_review_save),
            MONITOR_HIT_VIEW: CommandSpec(handler=self._command_monitoring_hit_view),
        }

    # --- 读取 ---

    def read(self, kind: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """处理只读查询；返回与 `protocol.READ_KINDS` 对应的业务投影。"""
        if kind == "system.status":
            return self._status()
        if kind == "import.batches":
            return self.imports.list_batches(payload)
        if kind == "import.batch":
            return self.imports.batch_detail(payload)
        if kind == "import.requests":
            return self.imports.list_requests(payload)
        if kind == "import.draft":
            return self.drafts.read()
        if kind == "candidate.queue":
            return self.classification.read_queue(payload)
        if kind == CANDIDATE_CLEANUP_POOL:
            return self.classification.read_cleanup_pool(payload)
        if kind == "candidate.detail":
            return self.classification.read_detail(payload)
        if kind == "observation.groups":
            return self.observation.read_groups(payload)
        if kind == "observation.view":
            return self.observation.read_view(payload)
        if kind == "security.search":
            return self.observation.search(payload)
        if kind == "note.list":
            return self.notes.read_page(payload)
        if kind == MARKET_STATUS:
            return self.market.read_status(payload)
        if kind == MARKET_SERIES:
            return self.market.read_series(payload)
        if kind == MARKET_ANALYSIS:
            return self.market.read_analysis(payload)
        if kind == MARKET_STATISTICS:
            return self.market.read_statistics(payload)
        if kind == MARKET_UPDATE:
            return self.market.read_update(payload)
        if kind in _RESEARCH_READ_KINDS:
            return self._read_research(kind, payload)
        if kind == COLLAB_READ_OVERVIEW:
            return self.collaboration.read_overview(payload)
        if kind == COLLAB_READ_SESSION:
            return self.collaboration.read_session(payload)
        if kind == COLLAB_READ_INPUT:
            return self.collaboration.read_input(payload)
        if kind == COLLAB_READ_CONTEXT:
            return self.collaboration.read_context(payload)
        if kind == COLLAB_READ_CONFLICTS:
            return self.collaboration.read_conflicts(payload)
        if kind == MONITOR_STATUS:
            return self.monitoring.read_status(payload)
        if kind == MONITOR_HITS:
            return self.monitoring.read_hits(payload)
        if kind == MONITOR_HIT:
            return self.monitoring.read_hit(payload)
        if kind == MONITOR_RULES:
            return self.monitoring.read_rules(payload)
        if kind == MONITOR_REVIEWS:
            return self.monitoring.read_reviews(payload)
        if kind == MONITOR_REVIEW:
            return self.monitoring.read_review(payload)
        if kind == MONITOR_SIGNAL:
            return self.monitoring.read_signal(payload)
        if kind == MONITOR_DATES:
            return self.monitoring.read_dates(payload)
        if kind == STATS_BUSINESS:
            return self.statistics.read_business(payload)
        if kind == STATS_IMPORT_ITEMS:
            return self.statistics.read_import_items(payload)
        if kind == STATS_CLASSIFICATION_ITEMS:
            return self.statistics.read_classification_items(payload)
        if kind == STATS_OBSERVATION_ITEMS:
            return self.statistics.read_observation_items(payload)
        raise CoreError(
            protocol.ERR_UNKNOWN_READ_KIND,
            f"未知的只读查询 {kind!r}；支持：{', '.join(protocol.READ_KINDS)}",
        )

    def _read_research(self, kind: str, payload: dict[str, Any] | None) -> dict[str, Any]:
        """Research 的只读分派：七个种类共用同一组实现，主分发表只留一个入口。"""
        handlers = {
            RESEARCH_SNAPSHOTS: self.research.read_snapshots,
            RESEARCH_SNAPSHOT: self.research.read_snapshot,
            RESEARCH_SNAPSHOT_DATA: self.research.read_snapshot_data,
            RESEARCH_ARTIFACTS: self.research.read_artifacts,
            RESEARCH_ARTIFACT: self.research.read_artifact,
            RESEARCH_SELECTION: self.research.read_selection,
            RESEARCH_COMPARE: self.research.read_compare,
            KNOWLEDGE_LIST: self.knowledge.list,
            KNOWLEDGE_ITEM: self.knowledge.read,
        }
        return handlers[kind](payload)

    def _status(self) -> dict[str, Any]:
        return {
            "ready": True,
            "protocol": protocol.PROTOCOL_VERSION,
            "dataDir": str(self.data_dir),
            "dbPath": str(self.storage.db_path),
            "schemaVersion": self.schema_version,
            "python": sys.version.split()[0],
            "workerPid": os.getpid(),
            "startedAt": self.started_at,
            "receipts": self.storage.count_receipts(),
            "securities": len(self.catalog),
            "securitiesSource": self.catalog.source.get("effective_trade_date"),
            "researchRecovery": {
                "recovered": len(self.research_recovery["recovered"]),
                "abandoned": len(self.research_recovery["abandoned"]),
                "missing": len(self.research_recovery["missing"]),
            },
        }

    # --- 执行 ---

    def execute(
        self,
        request_id: str,
        actor: object,
        command: dict[str, Any],
    ) -> dict[str, Any]:
        """执行一条命令并落回执；同一个 requestId 只产生一条事实。

        `actor` 在正式接线下是 Host 从真实调用填好的对象（`kind`、`sessionId`、
        `inputId`、`toolCallId`）；旧调用只传操作者字符串时按人工处理。

        人工领域写入在提交前先查同对象的在途 Agent 写入：命中时只登记 pending
        冲突并返回 `status="conflict"`，不写回执、不提交，原请求可用冲突行重放。
        """
        actor_context = _actor_context(actor)
        actor_id = actor_context.actor_id
        if not isinstance(request_id, str) or not request_id:
            raise CoreError(protocol.ERR_INVALID_REQUEST_ID, "requestId 必须是非空字符串")

        name = command.get("name")
        if not isinstance(name, str) or not name:
            raise CoreError(protocol.ERR_INVALID_COMMAND, "command.name 必须是非空字符串")
        spec = self._commands.get(name)
        if spec is None:
            raise CoreError(
                protocol.ERR_UNKNOWN_COMMAND,
                f"未知命令 {name!r}；已登记：{', '.join(sorted(self._commands))}",
            )
        payload = command.get("input") or {}
        if not isinstance(payload, dict):
            raise CoreError(protocol.ERR_INVALID_INPUT, "command.input 必须是 JSON 对象")

        digest = request_fingerprint(actor_id, name, payload)
        existing = self.storage.get_receipt(request_id)
        if existing is not None:
            self._verify(request_id, existing, name, spec, actor_id, digest, payload)
            return self._answer(request_id, "replayed", existing)

        # 中断的导入已经把 requestId 记进受理记录：别的命令不能借走这个身份。
        owner = self.imports.command_owner(request_id)
        if owner is not None and owner != name:
            raise CoreError(
                protocol.ERR_REQUEST_CONFLICT,
                f"requestId={request_id!r} 已经用于 {owner} 的受理记录；请换一个 requestId",
            )
        self.monitoring.check_request_identity(request_id, name, digest)

        # 命令入口只读一次时钟；冲突登记、回执与后续收尾都用这一时刻。
        now = self._clock()
        if actor_context.kind == "human" and name in COLLAB_HUMAN_WRITE_COMMANDS:
            conflict = self.collaboration.detect_human_conflict(
                request_id=request_id,
                actor_id=actor_id,
                session_id=actor_context.session_id,
                command_name=name,
                payload=payload,
                fingerprint=digest,
                now=now,
            )
            if conflict is not None:
                return {
                    "requestId": request_id,
                    "status": "conflict",
                    "conflict": conflict,
                }
        return self._run_command(
            request_id, actor_id, name, payload, now, digest=digest, actor=actor_context
        )

    def _run_command(
        self,
        request_id: str,
        actor_id: str,
        name: str,
        payload: dict[str, Any],
        now: datetime,
        *,
        digest: str | None = None,
        actor: ActorContext | None = None,
    ) -> dict[str, Any]:
        """执行命令并返回 execute 形状的结果；可被协作收尾在既有事务里重放。

        `digest` 允许收尾方按人工请求的原始身份记回执：它可能刷新过
        `expectedRevision`/`expectedGroups` 再执行，但仍然是同一次请求。
        """
        spec = self._commands.get(name)
        if spec is None:
            raise CoreError(protocol.ERR_UNKNOWN_COMMAND, f"未知命令 {name!r}")
        digest = digest if digest is not None else request_fingerprint(actor_id, name, payload)
        existing = self.storage.get_receipt(request_id)
        if existing is not None:
            self._verify(request_id, existing, name, spec, actor_id, digest, payload)
            return self._answer(request_id, "replayed", existing)

        if actor is None:
            self.monitoring.check_request_identity(request_id, name, digest)
        request = CommandRequest(
            request_id=request_id,
            actor_id=actor_id,
            now=now,
            fingerprint=digest,
            actor=actor if actor is not None else ActorContext(actor_id, "human", None, None, None),
        )
        result = spec.handler(request, payload)
        row = self.storage.get_receipt(request_id)
        if result is None:
            assert row is not None
            self._verify(request_id, row, name, spec, actor_id, digest, payload)
            return self._answer(request_id, "replayed", row)
        if row is None and spec.deferred_receipt:
            # 异步命令只受理，不伪造已提交的回执：后台线程会在业务事实结算时
            # 用同一个 requestId 写入真正回执。这里明确返回 accepted（不是
            # committed），receipt 为空，避免调用方把临时回执当成可读事实。
            return {
                "requestId": request_id,
                "status": "accepted",
                "receipt": None,
                "result": result,
            }
        if row is None:
            row, inserted = self.storage.record_receipt(
                request_id=request_id,
                command_name=name,
                actor_id=actor_id,
                status="committed",
                created_at=utc_stamp(request.now),
                fingerprint=digest,
                result=result,
            )
            return self._answer(request_id, "committed" if inserted else "replayed", row)
        # 命令自己把回执与最后一批事实写在同一事务里。身份已经由它在受理摘要上核对过，
        # 这里不再重比一次：此时上传暂存已按正常流程清理，重比只会把好请求判成冲突。
        self._assert_same_actor(request_id, row, actor_id)
        return self._answer(request_id, "committed", row)

    def receipt(self, request_id: str) -> dict[str, Any]:
        """按 requestId 读回既存事实。"""
        if not isinstance(request_id, str) or not request_id:
            raise CoreError(protocol.ERR_INVALID_REQUEST_ID, "requestId 必须是非空字符串")
        row = self.storage.get_receipt(request_id)
        if row is None:
            raise CoreError(protocol.ERR_RECEIPT_NOT_FOUND, f"没有 requestId={request_id!r} 的回执")
        return {"receipt": self._public_receipt(row), "result": self._receipt_result(row)}

    def close(self) -> None:
        """收尾：先停后台检查与采集，再让 SQLite 落盘并关闭连接。"""
        self.monitoring.close()
        self.market.close()
        self.storage.close()

    # --- 内部 ---

    @staticmethod
    def _answer(request_id: str, status: str, row: dict[str, Any]) -> dict[str, Any]:
        return {
            "requestId": request_id,
            "status": status,
            "receipt": Core._public_receipt(row),
            "result": Core._receipt_result(row),
        }

    @staticmethod
    def _receipt_result(row: dict[str, Any]) -> dict[str, Any]:
        result = row["result"]
        if row["commandName"] == IMPORT_SUBMIT:
            return public_import_result(result)
        if row["commandName"] in (CANDIDATE_VIEW, CANDIDATE_FILTER, CANDIDATE_NAVIGATE, CANDIDATE_RESTART):
            return public_browse_result(result)
        if row["commandName"] in (OBSERVATION_UPDATE, OBSERVATION_FOCUS):
            return public_view_position(result)
        return result

    @staticmethod
    def _assert_same_actor(request_id: str, row: dict[str, Any], actor_id: str) -> None:
        """同一 requestId 只能由同一个操作者继续；空记录来自旧库，按未知处理。"""
        recorded = row.get("actorId") or ""
        if recorded and recorded != actor_id:
            raise CoreError(
                protocol.ERR_REQUEST_CONFLICT,
                f"requestId={request_id!r} 已经属于另一个操作者；请换一个 requestId 重新提交",
            )

    @staticmethod
    def _verify(
        request_id: str,
        row: dict[str, Any],
        command_name: str,
        spec: CommandSpec,
        actor_id: str,
        digest: str,
        payload: dict[str, Any],
    ) -> None:
        """同身份必须是同一件事：导入按受理摘要核对，其余按通用入参指纹。

        通用指纹包含整份入参，而上传引用只是上传位置：导入若按它比较，
        "同内容换一个引用重传"会被误判成换了内容，读不回已提交的效果。
        """
        if spec.identity is not None:
            Core._assert_same_actor(request_id, row, actor_id)
            if row["commandName"] != command_name or (
                command_name == COLLAB_WRITE_BEGIN
                and row["result"]["write"]["requestId"] != str(payload.get("requestId", "")).strip()
            ):
                raise CoreError(
                    protocol.ERR_REQUEST_CONFLICT,
                    f"requestId={request_id!r} 已经用于另一条命令或领域请求",
                )
            spec.identity(request_id, actor_id, payload)
            return
        recorded = row.get("fingerprint") or ""
        if recorded and recorded != digest:
            raise CoreError(
                protocol.ERR_REQUEST_CONFLICT,
                f"requestId={request_id!r} 已经用于另一份内容；请换一个 requestId 重新提交",
            )

    @staticmethod
    def _public_receipt(row: dict[str, Any]) -> dict[str, Any]:
        return {
            "requestId": row["requestId"],
            "commandName": row["commandName"],
            "actorId": row["actorId"],
            "status": row["status"],
            "createdAt": row["createdAt"],
        }

    # --- 命令 ---

    def _command_smoke_echo(self, request: CommandRequest, payload: dict[str, Any]) -> dict[str, Any]:
        """最小跨进程验证命令：回显输入并带上真实 worker 身份。"""
        message = payload.get("message", "")
        if not isinstance(message, str):
            raise CoreError(protocol.ERR_INVALID_INPUT, "input.message 必须是字符串")
        if len(message) > MAX_MESSAGE_CHARS:
            raise CoreError(
                protocol.ERR_INVALID_INPUT, f"input.message 不得超过 {MAX_MESSAGE_CHARS} 字符"
            )
        return {
            "command": "smoke.echo",
            "echo": message,
            "workerPid": os.getpid(),
            "protocol": protocol.PROTOCOL_VERSION,
            "dataDir": str(self.data_dir),
            "executedAt": utc_stamp(request.now),
        }

    def _command_import_submit(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """导入：受理事实先落库，再逐来源发布；回执与最后一批同事务提交。

        发布成功后立即登记一轮只针对新证券的后台补取：用户可以继续归类，
        行情在同一个更新流程里补齐，不阻塞导入结果。
        """
        result = self.imports.submit(
            request_id=request.request_id,
            actor_id=request.actor_id,
            payload=payload,
            now=request.now,
        )
        self._trigger_market_for_import(result, request)
        return result

    def _command_import_resolve(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """批次内确认：选工作表/代码列或补录链接代码，沿用原来源与导入日。"""
        result = self.imports.resolve(
            request_id=request.request_id,
            actor_id=request.actor_id,
            fingerprint=request.fingerprint,
            payload=payload,
            now=request.now,
        )
        self._trigger_market_for_import(result, request)
        return result

    def _command_import_retry(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """从受理时保留的原件重试一个被拒绝的批次。"""
        result = self.imports.retry(
            request_id=request.request_id,
            actor_id=request.actor_id,
            fingerprint=request.fingerprint,
            payload=payload,
            now=request.now,
        )
        self._trigger_market_for_import(result, request)
        return result

    def _trigger_market_for_import(
        self, result: dict[str, Any], request: CommandRequest
    ) -> None:
        """按本次发布批次里真正新增的证券登记后台行情补取。"""
        if not self._market_fetch_on_import:
            return
        batch_ids: list[str] = []
        sources = result.get("sources")
        if isinstance(sources, list):
            batch_ids = [
                str(source["batchId"])
                for source in sources
                if isinstance(source, dict) and source.get("batchId")
            ]
        batch = result.get("batch")
        if isinstance(batch, dict) and batch.get("batchId"):
            batch_ids.append(str(batch["batchId"]))
        if not batch_ids:
            return
        try:
            with self.storage.transaction(read_only=True) as conn:
                new_ids = market_store.imported_ids_for_batches(conn, batch_ids)
            if not new_ids:
                return
            self.market.refresh(
                {"mode": "new", "securityIds": new_ids},
                now=request.now,
            )
        except Exception as exc:
            # 行情补取失败不能改变导入结果；用户可在数据中心看到失败并重试。
            print(
                f"[dailyscreen-core] 导入后行情补取登记失败：{type(exc).__name__}: {exc}",
                file=sys.stderr,
                flush=True,
            )

    def _command_draft_write(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """保存代码草稿（带修订号，别处改过就冲突）。"""
        return self.drafts.write(
            request_id=request.request_id,
            actor_id=request.actor_id,
            fingerprint=request.fingerprint,
            payload=payload,
            now=request.now,
        )

    def _command_draft_handoff(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """登记选股结果，可预填空草稿；不发布候选。"""
        return self.drafts.handoff(
            request_id=request.request_id,
            actor_id=request.actor_id,
            fingerprint=request.fingerprint,
            payload=payload,
            now=request.now,
        )

    def _command_draft_apply(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """用户决定怎么处理这次交接：替换、追加或保留当前编辑。"""
        return self.drafts.apply(
            request_id=request.request_id,
            actor_id=request.actor_id,
            fingerprint=request.fingerprint,
            payload=payload,
            now=request.now,
        )

    def _command_candidate_act(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """逐股或批量归类：状态门、版本核对、处理记录与回执同一事务。"""
        return self.classification.act(
            request.request_id,
            request.actor_id,
            request.fingerprint,
            payload,
            request.now,
        )

    def _command_candidate_navigate(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """沿本轮浏览路径前进或回看；迟到的命令按当前真实位置回报。"""
        return self.classification.navigate(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_candidate_view(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """手动打开一只候选（列表点选、跨工作区跳转）。"""
        return self.classification.view(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_candidate_filter(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """应用筛选、搜索、结果范围与排序。"""
        return self.classification.filter_view(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_candidate_cleanup(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """把待归类池清出为已清理，保留导入与处理事实。"""
        return self.classification.cleanup(
            request.request_id,
            request.actor_id,
            request.fingerprint,
            payload,
            request.now,
        )

    def _command_candidate_restart(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """结束本轮并重新从当前筛选落位。"""
        return self.classification.restart(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_observation_group_create(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.observation.create_group(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_observation_group_rename(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.observation.rename_group(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_observation_group_delete(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.observation.delete_group(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_observation_membership_save(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.observation.save_membership(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_observation_observe(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """加入观察；Agent 在加入时附带星标时，逐个组复核委派范围（ADR 0005）。"""
        if request.actor.kind == "agent":
            raw_groups = payload.get("starGroupIds")
            if isinstance(raw_groups, list):
                for group_id in raw_groups:
                    if isinstance(group_id, str) and group_id.strip():
                        self.collaboration.check_agent_scope(
                            actor_kind=request.actor.kind,
                            session_id=request.actor.session_id,
                            input_id=request.actor.input_id,
                            group_id=group_id.strip(),
                        )
        return self.observation.observe(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_observation_skip(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.observation.skip(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_observation_leave(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.observation.leave(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_observation_update(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.observation.update_view(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_observation_focus(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.observation.focus(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_observation_star_set(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """组内星标：人工与获准 Agent 走同一命令，Agent 的组与证券范围在这里复核。"""
        if request.actor.kind == "agent":
            group_id = payload.get("groupId")
            security_id = payload.get("securityId")
            self.collaboration.check_agent_scope(
                actor_kind=request.actor.kind,
                session_id=request.actor.session_id,
                input_id=request.actor.input_id,
                security_id=security_id if isinstance(security_id, str) else None,
                group_id=group_id if isinstance(group_id, str) else None,
            )
        return self.observation.set_star(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_note_create(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.notes.create(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_note_update(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.notes.update(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_note_delete(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        return self.notes.delete(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_market_refresh(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """登记一轮行情更新；采集在后台线程执行，命令立即返回业务操作 ID。

        注册与回执由 Market 在同一事务里落库：回执写失败时这一轮也回滚，
        同一个 requestId 重放不会重复登记采集。
        """
        return self.market.refresh(
            payload,
            now=request.now,
            receipt=(request.request_id, request.actor_id, request.fingerprint),
        )

    def _command_market_cancel(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """取消尚未开始的采集；取消标记与回执同事务，已保存的结果保留。"""
        return self.market.cancel(
            payload,
            now=request.now,
            receipt=(request.request_id, request.actor_id, request.fingerprint),
        )

    # --- 研究与成果 -------------------------------------------------------

    def _command_research_capture(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """从统计入口固定本次输入；固定输入由工作台在确认口径后创建。"""
        if request.actor.kind != "human":
            raise CoreError(
                protocol.ERR_OUT_OF_SCOPE,
                "固定输入由工作台统计入口创建；关联会话可直接使用已交付的快照",
            )
        return self.research.capture(
            request.request_id,
            request.actor_id,
            request.fingerprint,
            payload,
            request.now,
            receipt=(request.request_id, request.actor_id, request.fingerprint),
        )

    def _command_research_adopt(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """采用结构化成果：调用者身份与固定输入依据由 Host 填入的 actor 决定。"""
        return self.research.adopt(
            request.request_id,
            request.actor,
            request.actor_id,
            request.fingerprint,
            payload,
            request.now,
            receipt=(request.request_id, request.actor_id, request.fingerprint),
        )

    def _command_research_followup(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """把成果版本中的选区交给指定会话；实际发送仍由用户在原生输入区完成。"""
        return self.research.followup(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    # --- 共享知识与方法 ---------------------------------------------------

    def _command_knowledge_create(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """从实际成果沉淀共享知识/方法首版：输入授权与来源/案例由 Knowledge 核对。"""
        return self.knowledge.create(
            request.request_id,
            request.actor,
            request.actor_id,
            request.fingerprint,
            payload,
            request.now,
            receipt=(request.request_id, request.actor_id, request.fingerprint),
        )

    def _command_knowledge_revise(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """修订生成新版本；expectedVersion 过期时返回 state-conflict。"""
        return self.knowledge.revise(
            request.request_id,
            request.actor,
            request.actor_id,
            request.fingerprint,
            payload,
            request.now,
            receipt=(request.request_id, request.actor_id, request.fingerprint),
        )

    def _command_knowledge_disable(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """停用最新版本：从有效发现中移除，历史版本与已采用记录保留。"""
        return self.knowledge.disable(
            request.request_id,
            request.actor,
            request.actor_id,
            request.fingerprint,
            payload,
            request.now,
            receipt=(request.request_id, request.actor_id, request.fingerprint),
        )

    def _command_knowledge_adopt(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """在本次输入明确采用一个有效版本，并绑定实际内容与关联依据。"""
        return self.knowledge.adopt(
            request.request_id,
            request.actor,
            request.actor_id,
            request.fingerprint,
            payload,
            request.now,
            receipt=(request.request_id, request.actor_id, request.fingerprint),
        )

    # --- 协作 ---

    def _command_collaboration_deliver(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """登记交付：固定范围与引用、生成标记与草稿正文、关联目标 Session。"""
        return self.collaboration.deliver(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_collaboration_input_bind(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """原生发送后按标记绑定输入；同 (sessionId, nativeMessageId) 幂等。"""
        return self.collaboration.bind_input(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_collaboration_reference_fix(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """插入页面对象时固定只读引用：分配 refId、序列化标签并幂等保存。"""
        return self.collaboration.fix_reference(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_collaboration_reference_bind(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """原生发送后按消息幂等绑定引用；引用不可读时返回 context-unavailable。"""
        return self.collaboration.bind_references(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_collaboration_child_register(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """登记原生子会话；范围取父会话最近一条已绑定输入。"""
        return self.collaboration.register_child(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_collaboration_write_begin(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """领域写入前登记在途行，校验关联、挂起、输入依据与对象范围。"""
        return self.collaboration.begin_write(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_collaboration_write_settle(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """按真实结果结算在途行。"""
        return self.collaboration.settle_write(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_collaboration_hold(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """手动挂起会话：拦住新的领域写入；原生暂停由 Host 负责。"""
        return self.collaboration.hold(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_collaboration_resume(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """显式继续：解除领域挂起。"""
        return self.collaboration.resume(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_collaboration_conflict_choose(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """两种裁决：Agent 优先作废人工请求；人工优先等待或立即收尾。"""
        return self.collaboration.choose_conflict(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_collaboration_conflict_commit(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """人工优先收尾：确认无在途、刷新版本后经同一命令实现提交。"""
        return self.collaboration.commit_conflict(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    # --- 监控与周期复盘 ---------------------------------------------------

    def _command_monitoring_run(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any] | None:
        """按需评估到期或指定交易日；相同依据重跑读回已有结果。"""
        return self.monitoring.run(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_monitoring_rule_update(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """版本化调整规则；Agent 需要单独授予的规则管理范围。"""
        if request.actor.kind == "agent":
            self.collaboration.check_agent_scope(
                actor_kind=request.actor.kind,
                session_id=request.actor.session_id,
                input_id=request.actor.input_id,
                monitoring=True,
            )
        return self.monitoring.rule_update(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_monitoring_review_save(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """显式留存当次采用的监控结果；之后按固定结果 ID 读回。"""
        return self.monitoring.review_save(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )

    def _command_monitoring_hit_view(
        self, request: CommandRequest, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """记录一次已浏览；提示仍留在原评估日列表。"""
        return self.monitoring.hit_view(
            request.request_id, request.actor_id, request.fingerprint, payload, request.now
        )
