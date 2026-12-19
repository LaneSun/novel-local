// Discriminated union for unified multiplexed GET /api/events SSE stream.

import type {
  AuthStatusDto,
  RebuildStateSnapshotDto,
  SyncJobSummaryDto,
  SyncLogEntryDto,
  SyncQueueItemDto,
  SyncStateSnapshotDto,
} from "./api.ts";

export type SyncWarningCode =
  | "WENKU_UNTRANSLATED_0_0"
  | "NSFW_ACCOUNT_TOO_YOUNG"
  | "CHAPTER_UPSTREAM_5XX"
  | "MERGE_ALIGNMENT_RETRY"
  | "BOOK_FETCH_ERROR";

export type ServerSseEvent =
  | {
      type: "system.snapshot";
      ts: string;
      auth: AuthStatusDto;
      sync: SyncStateSnapshotDto;
      rebuild: RebuildStateSnapshotDto;
    }
  | {
      type: "auth.status_changed";
      ts: string;
      auth: AuthStatusDto;
    }
  | {
      type:
        | "sync.job_queued"
        | "sync.job_started"
        | "sync.job_paused"
        | "sync.job_resumed"
        | "sync.job_completed"
        | "sync.job_failed"
        | "sync.job_cancelled";
      ts: string;
      job: SyncJobSummaryDto;
      queue: SyncQueueItemDto[];
    }
  | {
      type: "sync.phase_changed";
      ts: string;
      jobId: string;
      phase: SyncJobSummaryDto["phase"];
    }
  | {
      type: "sync.book_progress";
      ts: string;
      jobId: string;
      bookKey: string;
      title: string;
      booksChecked: number;
      booksTotal: number;
      stage: "metadata" | "chapters" | "downloading_gpt" | "downloading_sakura" | "merging_volume";
      completedUnits: number;
      totalUnits: number;
    }
  | {
      type: "sync.book_updated";
      ts: string;
      bookKey: string;
      chaptersAdded: number;
      volumesUpdated: number;
    }
  | {
      type: "sync.log";
      ts: string;
      entry: SyncLogEntryDto;
    }
  | {
      type: "sync.item_warning";
      ts: string;
      jobId: string;
      bookKey: string;
      code: SyncWarningCode;
      message: string;
    }
  | {
      type: "sync.schedule_updated";
      ts: string;
      schedule: SyncStateSnapshotDto["schedule"];
    }
  | {
      type: "rebuild.started";
      ts: string;
      phase: "phase1" | "phase2" | "reconciling";
      total: number;
    }
  | {
      type: "rebuild.progress";
      ts: string;
      phase: "phase1" | "phase2" | "reconciling";
      processed: number;
      total: number;
      message: string | null;
    }
  | {
      type: "rebuild.completed";
      ts: string;
      lastRebuiltAt: string;
    };
