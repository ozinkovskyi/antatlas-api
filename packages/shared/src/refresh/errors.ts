// Typed errors thrown by the RefreshLifecycle aggregate. Routes catch
// them and map to specific HTTP responses; the typed shape avoids the
// "instanceof Error + string-match the message" anti-pattern.

export class AlreadyRunningError extends Error {
  readonly syncJobId: string;
  constructor(syncJobId: string) {
    super(`Refresh chain already running (sync_job ${syncJobId})`);
    this.name = "AlreadyRunningError";
    this.syncJobId = syncJobId;
  }
}

// Thrown when enqueue() returns a Job whose finishedOn/failedReason is
// non-null — BullMQ silently dedup'd against a completed/failed prior
// job instead of enqueueing fresh work. Pre-aggregate this was invisible
// and caused the "Refresh hangs at 0%" class of incidents.
export class EnqueueDedupHitError extends Error {
  readonly jobName: string;
  readonly jobId: string;
  readonly finishedOn: number | null;
  constructor(jobName: string, jobId: string, finishedOn: number | null) {
    super(
      `BullMQ silently dedup'd ${jobName} (jobId=${jobId}); existing job finishedOn=${finishedOn}`,
    );
    this.name = "EnqueueDedupHitError";
    this.jobName = jobName;
    this.jobId = jobId;
    this.finishedOn = finishedOn;
  }
}

export class IllegalTransitionError extends Error {
  readonly syncJobId: string;
  readonly fromStatus: string;
  readonly toStage: string;
  constructor(syncJobId: string, fromStatus: string, toStage: string) {
    super(
      `Cannot advance sync_job ${syncJobId} to stage="${toStage}" — current status="${fromStatus}" is terminal`,
    );
    this.name = "IllegalTransitionError";
    this.syncJobId = syncJobId;
    this.fromStatus = fromStatus;
    this.toStage = toStage;
  }
}

export class OrgNotFoundError extends Error {
  readonly orgId: string;
  constructor(orgId: string) {
    super(`Organization ${orgId} not found`);
    this.name = "OrgNotFoundError";
    this.orgId = orgId;
  }
}
