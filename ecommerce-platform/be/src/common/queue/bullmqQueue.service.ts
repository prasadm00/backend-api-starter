/**
 * BullMQ (Redis) queue publisher.
 *
 * Implements `QueueService` for the "ecommerce-events" queue. Each publish is
 * also recorded in the in-memory `localQueueService`. BullMQ errors are thrown so
 * the transactional outbox (the only caller) can retry instead of losing events.
 */
import { Queue, type ConnectionOptions } from "bullmq";
import type { QueueService } from "./queue.interface.js";
import { localQueueService } from "./localQueue.service.js";
import { logger } from "../logger.js";
import { env } from "../../config/env.js";

/**
 * Builds BullMQ connection options from `REDIS_URL`.
 *
 * @param forWorker `true` for the worker's blocking connection, which BullMQ needs
 *   `maxRetriesPerRequest: null` for. The producer side uses 1 retry and no offline
 *   queue so a publish fails fast when Redis is down instead of hanging the request.
 */
export function redisQueueConnection(forWorker = false): ConnectionOptions {
  const url = new URL(env.REDIS_URL);
  return {
    host: url.hostname,
    port: Number(url.port) || 6379,
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    maxRetriesPerRequest: forWorker ? null : 1,
    enableOfflineQueue: false,
  };
}

export class BullMqQueueService implements QueueService {
  private queue: Queue | null = null;

  /**
   * Lazily creates the Queue on first use. Returns `null` in the test environment
   * (no Redis needed) or if construction fails; callers then rely on the local record.
   */
  private getQueue(): Queue | null {
    if (env.NODE_ENV === "test") {
      return null;
    }
    if (!this.queue) {
      try {
        this.queue = new Queue("ecommerce-events", {
          connection: redisQueueConnection(),
        });
      } catch (err) {
        logger.warn(
          { err },
          "BullMQ queue initialization failed; using local fallback",
        );
        return null;
      }
    }
    return this.queue;
  }

  /**
   * Enqueues an event job, retrying up to 4 attempts with exponential backoff
   * (1s base). Finished jobs are trimmed to the last 500 completed / failed.
   *
   * @param jobId Optional idempotency key. BullMQ ignores an add whose jobId already
   *   exists, so passing a stable id (the outbox passes the row id) avoids duplicate jobs.
   *
   * @throws When the queue is unavailable or Redis rejects the job (outside tests).
   *   The outbox relies on this: it only stamps `publishedAt` after a successful
   *   enqueue, so a throw leaves the row pending and it is retried on the next poll.
   */
  async publish(
    eventName: string,
    payload: unknown,
    jobId?: string,
  ): Promise<void> {
    // Always record locally first, so the event is visible even without Redis.
    await localQueueService.publish(eventName, payload);

    // Tests run without Redis by design; the local record above is the whole publish.
    if (env.NODE_ENV === "test") return;

    const q = this.getQueue();
    if (!q) {
      // Must throw: the outbox only marks an event published when this resolves,
      // so silently returning here would drop the email for good.
      throw new Error("BullMQ queue unavailable; event not enqueued");
    }
    try {
      await q.add(eventName, payload, {
        ...(jobId ? { jobId } : {}),
        attempts: 4,
        backoff: { type: "exponential", delay: 1000 },
        removeOnComplete: 500,
        removeOnFail: 500,
      });
      logger.info({ eventName, jobId }, "BullMQ job enqueued");
    } catch (err) {
      logger.warn(
        { err, eventName, jobId },
        "Failed to push to BullMQ queue; caller will retry",
      );
      throw err;
    }
  }

  /** Closes the Redis connection if a queue was opened. Called during graceful shutdown. */
  async close(): Promise<void> {
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
  }
}

/** Shared instance; also exported as `queueService` from `queue/index.ts`. */
export const bullMqQueueService = new BullMqQueueService();
