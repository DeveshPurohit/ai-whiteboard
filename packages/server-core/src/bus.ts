import { Redis } from 'ioredis';
import { EventEmitter } from 'node:events';

export interface SyncBusMessage {
  kind: 'update' | 'awareness';
  boardId: string;
  payload: string; // base64-encoded Yjs update or awareness update
  instanceId: string;
  actorId?: string;
  origin?: string;
}

export interface BoardEventMessage {
  kind:
    | 'ai_progress'
    | 'ai_complete'
    | 'ai_failed'
    | 'ai_undone'
    | 'comment_created'
    | 'comment_resolved'
    | 'snapshot_created'
    | 'board_restored';
  boardId: string;
  data: Record<string, unknown>;
}

export interface UserEventMessage {
  kind: 'notification';
  userId: string;
  data: Record<string, unknown>;
}

export interface AiJobEnvelope {
  jobId: string;
  boardId: string;
}

export interface MessageBus {
  kind: 'redis' | 'memory';
  publishSync(msg: SyncBusMessage): Promise<void>;
  subscribeSync(boardId: string, handler: (msg: SyncBusMessage) => void): Promise<() => Promise<void>>;
  publishBoardEvent(msg: BoardEventMessage): Promise<void>;
  subscribeBoardEvents(boardId: string, handler: (msg: BoardEventMessage) => void): Promise<() => Promise<void>>;
  publishUserEvent(msg: UserEventMessage): Promise<void>;
  subscribeUserEvents(userId: string, handler: (msg: UserEventMessage) => void): Promise<() => Promise<void>>;
  enqueueAiJob(job: AiJobEnvelope): Promise<void>;
  startAiJobConsumer(handler: (job: AiJobEnvelope) => Promise<void>): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

const AI_QUEUE_KEY = 'mirro:ai:jobs';
const syncChannel = (boardId: string) => `mirro:sync:${boardId}`;
const eventChannel = (boardId: string) => `mirro:events:${boardId}`;
const userChannel = (userId: string) => `mirro:user:${userId}`;

/** In-memory bus used when REDIS_URL is not configured (single-process dev / unit tests). */
class MemoryMessageBus implements MessageBus {
  kind: 'memory' = 'memory';
  private emitter = new EventEmitter();
  private aiHandlers: Array<(job: AiJobEnvelope) => Promise<void>> = [];

  constructor() {
    this.emitter.setMaxListeners(200);
  }

  async publishSync(msg: SyncBusMessage): Promise<void> {
    this.emitter.emit(syncChannel(msg.boardId), msg);
  }

  async subscribeSync(boardId: string, handler: (msg: SyncBusMessage) => void) {
    const ch = syncChannel(boardId);
    this.emitter.on(ch, handler);
    return async () => {
      this.emitter.off(ch, handler);
    };
  }

  async publishBoardEvent(msg: BoardEventMessage): Promise<void> {
    this.emitter.emit(eventChannel(msg.boardId), msg);
  }

  async subscribeBoardEvents(boardId: string, handler: (msg: BoardEventMessage) => void) {
    const ch = eventChannel(boardId);
    this.emitter.on(ch, handler);
    return async () => {
      this.emitter.off(ch, handler);
    };
  }

  async publishUserEvent(msg: UserEventMessage): Promise<void> {
    this.emitter.emit(userChannel(msg.userId), msg);
  }

  async subscribeUserEvents(userId: string, handler: (msg: UserEventMessage) => void) {
    const ch = userChannel(userId);
    this.emitter.on(ch, handler);
    return async () => {
      this.emitter.off(ch, handler);
    };
  }

  async enqueueAiJob(job: AiJobEnvelope): Promise<void> {
    setImmediate(() => {
      for (const h of this.aiHandlers) {
        h(job).catch((err) => console.error('[memory-bus] ai job error', err));
      }
    });
  }

  async startAiJobConsumer(handler: (job: AiJobEnvelope) => Promise<void>) {
    this.aiHandlers.push(handler);
    return async () => {
      this.aiHandlers = this.aiHandlers.filter((h) => h !== handler);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

/** Redis Pub/Sub + Queue bus used for multi-instance horizontal scaling. */
class RedisMessageBus implements MessageBus {
  kind: 'redis' = 'redis';
  private pub: Redis;
  private sub: Redis;
  private queueClient: Redis;
  private listeners = new Map<string, Set<(raw: string) => void>>();
  private consumerStopped = false;

  constructor(redisUrl: string) {
    this.pub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.sub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.queueClient = new Redis(redisUrl, { maxRetriesPerRequest: null });

    this.sub.on('message', (channel, message) => {
      const handlers = this.listeners.get(channel);
      if (!handlers) return;
      for (const fn of handlers) fn(message);
    });
  }

  private async addChannelHandler<T>(channel: string, handler: (msg: T) => void) {
    const wrapped = (raw: string) => {
      try {
        handler(JSON.parse(raw) as T);
      } catch (err) {
        console.error('[redis-bus] parse error on', channel, err);
      }
    };
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
      await this.sub.subscribe(channel);
    }
    set.add(wrapped);

    return async () => {
      const cur = this.listeners.get(channel);
      if (!cur) return;
      cur.delete(wrapped);
      if (cur.size === 0) {
        this.listeners.delete(channel);
        await this.sub.unsubscribe(channel);
      }
    };
  }

  async publishSync(msg: SyncBusMessage): Promise<void> {
    await this.pub.publish(syncChannel(msg.boardId), JSON.stringify(msg));
  }

  async subscribeSync(boardId: string, handler: (msg: SyncBusMessage) => void) {
    return this.addChannelHandler(syncChannel(boardId), handler);
  }

  async publishBoardEvent(msg: BoardEventMessage): Promise<void> {
    await this.pub.publish(eventChannel(msg.boardId), JSON.stringify(msg));
  }

  async subscribeBoardEvents(boardId: string, handler: (msg: BoardEventMessage) => void) {
    return this.addChannelHandler(eventChannel(boardId), handler);
  }

  async publishUserEvent(msg: UserEventMessage): Promise<void> {
    await this.pub.publish(userChannel(msg.userId), JSON.stringify(msg));
  }

  async subscribeUserEvents(userId: string, handler: (msg: UserEventMessage) => void) {
    return this.addChannelHandler(userChannel(userId), handler);
  }

  async enqueueAiJob(job: AiJobEnvelope): Promise<void> {
    await this.pub.lpush(AI_QUEUE_KEY, JSON.stringify(job));
  }

  async startAiJobConsumer(handler: (job: AiJobEnvelope) => Promise<void>) {
    this.consumerStopped = false;
    const loop = async () => {
      while (!this.consumerStopped) {
        try {
          const item = await this.queueClient.brpop(AI_QUEUE_KEY, 2);
          if (!item) continue;
          const job = JSON.parse(item[1]) as AiJobEnvelope;
          await handler(job);
        } catch (err) {
          if (!this.consumerStopped) {
            console.error('[redis-bus] ai worker consumer error', err);
            await new Promise((r) => setTimeout(r, 500));
          }
        }
      }
    };
    void loop();
    return async () => {
      this.consumerStopped = true;
    };
  }

  async close(): Promise<void> {
    this.consumerStopped = true;
    await Promise.allSettled([this.pub.quit(), this.sub.quit(), this.queueClient.quit()]);
  }
}

export function createMessageBus(redisUrl?: string): MessageBus {
  const url = redisUrl ?? process.env.REDIS_URL ?? '';
  if (url.startsWith('redis://') || url.startsWith('rediss://')) {
    return new RedisMessageBus(url);
  }
  return new MemoryMessageBus();
}
