/**
 * @file src/features/video-subtitle/content/translationScheduler.ts
 * 文件职责：限制视频字幕的翻译并发，避免预取字幕挤占当前播放句子的处理机会。
 * 主要内容：按 cue 身份或原文合并等待者、提升当前句优先级、限制预取占用；维护 O(1) 等待当前句计数以在两路已满且无当前句待启动或三路全满时跳过队列整理；支持仅丢弃未启动预取（retainPrefetches）及跳转抢占时同时中止在途旧预取（abortPrefetchesNotIn），且不在底层结算前提前归还并发名额。
 * 模块边界：只调度注入的翻译函数，不读取配置、播放器或浏览器消息；调用方管理译文缓存与时间轴。
 */
import {classifyVideoError} from './retryBackoff';
import type {VideoCueIdentity} from './readingMemory';

export interface VideoBatchItem {
    readonly key: string;
    readonly source: string;
    readonly identity: VideoCueIdentity;
}

export interface VideoTranslationBatch {
    enabled(): boolean;
    translate(items: readonly VideoBatchItem[], signal: AbortSignal): Promise<ReadonlyMap<string, string>>;
}

interface TranslationJob {
    singleOnly?: boolean;
    suppressFallback?: boolean;
    key: string;
    identity?: VideoCueIdentity;
    source: string;
    priority: number;
    started: boolean;
    controller: AbortController;
    promise: Promise<string>;
    resolve(value: string): void;
    reject(error: unknown): void;
}

function createSchedulerAbortError(message: string): Error {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

export class VideoTranslationScheduler {
    private readonly jobs = new Map<string, TranslationJob>();
    private active = 0;
    private waitingCurrentCount = 0;

    private scheduled = false;
    private batchDisabled = false;

    constructor(
        private readonly translate: (source: string, signal: AbortSignal, identity?: VideoCueIdentity) => Promise<string>,
        private readonly batch?: VideoTranslationBatch,
    ) {}

    get canBatch(): boolean {
        return !this.batchDisabled && this.batch?.enabled() === true;
    }

    private schedule(prefetch: boolean, identity?: VideoCueIdentity): void {
        // 仅合并同一轮预取；不设置凑批定时器，也不延后当前句。
        if (!prefetch || !identity || !this.canBatch) return this.pump();
        if (this.scheduled) return;
        this.scheduled = true;
        queueMicrotask(() => {
            this.scheduled = false;
            this.pump();
        });
    }

    request(source: string, prefetch = false, identity?: VideoCueIdentity): Promise<string> {
        const key = identity?.key ?? source;
        const existing = this.jobs.get(key);
        if (existing && !existing.controller.signal.aborted) {
            if (!prefetch && existing.priority !== 0) {
                existing.priority = 0;
                if (!existing.started) this.waitingCurrentCount += 1;
            }
            this.schedule(prefetch, identity);
            return existing.promise;
        }
        let resolve!: TranslationJob['resolve'];
        let reject!: TranslationJob['reject'];
        const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
        const priority = prefetch ? 1 : 0;
        const job: TranslationJob = {
            key, identity, source, priority, started: false,
            controller: new AbortController(), promise, resolve, reject,
        };
        if (priority === 0) this.waitingCurrentCount += 1;
        this.jobs.set(key, job);
        this.schedule(prefetch, identity);
        return promise;
    }

    /** 已入队的首句独立翻译，不等邻句的批量响应；仍属于可随 seek 取消的预取。 */
    isolateLead(key: string): void {
        const job = this.jobs.get(key);
        if (job && !job.started) job.singleOnly = true;
    }

    clear(): void {
        const error = createSchedulerAbortError('视频字幕轨道已切换');
        this.waitingCurrentCount = 0;
        this.batchDisabled = false;
        for (const job of this.jobs.values()) {
            job.controller.abort();
            job.reject(error);
        }
        this.jobs.clear();
    }

    /** 跳转后移除尚未启动的旧预取，保留当前请求和正在进行的翻译。 */
    retainPrefetches(sources: ReadonlySet<string>): string[] {
        const removed: string[] = [];
        for (const [source, job] of this.jobs) {
            if (job.started || job.priority === 0 || sources.has(source)) continue;
            const error = createSchedulerAbortError('字幕已离开预翻译窗口');
            job.controller.abort();
            job.reject(error);
            this.jobs.delete(source);
            removed.push(source);
        }
        return removed;
    }

    /** 跳转抢占：立即移除未启动旧预取，并向在途旧预取发送 abort 信号以尽快释放底层请求；返回所有已中止的键。 */
    abortPrefetchesNotIn(sources: ReadonlySet<string>): string[] {
        const aborted: string[] = [];
        for (const [source, job] of this.jobs) {
            if (job.priority === 0 || sources.has(source)) continue;
            job.controller.abort();
            aborted.push(source);
            if (!job.started) {
                const error = createSchedulerAbortError('字幕已离开预翻译窗口');
                job.reject(error);
                this.jobs.delete(source);
            }
        }
        return aborted;
    }

    private discardQueuedOnFailure(error: unknown): void {
        if (classifyVideoError(error).category === 'transient') return;
        // 429 / 鉴权失败时，缓存的冷却会拦新请求；也不能再派发已排队的旧批次。
        for (const [key, job] of this.jobs) {
            if (job.started) {
                job.suppressFallback = true;
                continue;
            }
            if (job.priority === 0) this.waitingCurrentCount -= 1;
            job.reject(createSchedulerAbortError('字幕翻译已暂停'));
            this.jobs.delete(key);
        }
    }

    private startBatch(group: TranslationJob[]): void {
        const controller = new AbortController();
        const aborted = () => {
            if (group.every(job => job.controller.signal.aborted)) controller.abort();
        };
        for (const job of group) {
            job.started = true;
            job.controller.signal.addEventListener('abort', aborted, {once: true});
        }
        this.active += 1;
        void Promise.resolve().then(() => {
            controller.signal.throwIfAborted();
            return this.batch!.translate(group.filter(job => !job.controller.signal.aborted)
                .map(({key, source, identity}) => ({key, source, identity: identity!})), controller.signal);
        }).then(results => {
            for (const job of group) {
                if (job.controller.signal.aborted) job.reject(createSchedulerAbortError('字幕翻译已取消'));
                else {
                    const text = results.get(job.key);
                    if (text?.trim()) job.resolve(text);
                    else this.retrySingle(job);
                }
            }
        }, error => {
            const invalid = error?.code === 'AI_MULTI_SEGMENT_RESPONSE_INVALID'
                && classifyVideoError(error).category === 'transient';
            if (!controller.signal.aborted) {
                if (invalid) this.batchDisabled = true;
                else this.discardQueuedOnFailure(error);
            }
            for (const job of group) {
                if (job.controller.signal.aborted) job.reject(createSchedulerAbortError('字幕翻译已取消'));
                else if (invalid) this.retrySingle(job);
                else job.reject(error);
            }
        }).finally(() => {
            this.active -= 1;
            for (const job of group) {
                job.controller.signal.removeEventListener('abort', aborted);
                if (!job.singleOnly && this.jobs.get(job.key) === job) this.jobs.delete(job.key);
            }
            this.pump();
        });
    }

    private retrySingle(job: TranslationJob): void {
        if (job.suppressFallback) {
            job.reject(createSchedulerAbortError('字幕翻译已暂停'));
            return;
        }
        job.singleOnly = true;
        job.started = false;
        if (job.priority === 0) this.waitingCurrentCount += 1;
    }

    private pump(): void {
        if (this.active >= 3) return;
        if (this.active >= 2 && this.waitingCurrentCount === 0) return;
        const waiting = [...this.jobs.values()].filter(job => !job.started)
            .sort((a, b) => a.priority - b.priority);
        for (let i = 0; i < waiting.length; i += 1) {
            const job = waiting[i]!;
            // 预取最多占两路，第三路留给当前字幕；总在途任务也严格限制为三路。
            if (this.active >= (job.priority === 0 ? 3 : 2)) break;
            if (job.priority !== 0 && job.identity && !job.singleOnly && this.canBatch) {
                const group: TranslationJob[] = [];
                let length = 0;
                const remaining = waiting.length - i;
                const limit = remaining === 6 ? 3 : remaining === 7 || remaining === 8 ? 4 : 5;
                for (let j = i; j < waiting.length && group.length < limit; j += 1) {
                    const next = waiting[j]!;
                    length += next.source.length;
                    if (!next.identity || next.singleOnly || length > 2_000) break;
                    group.push(next);
                }
                if (group.length >= 3) {
                    this.startBatch(group);
                    i += group.length - 1;
                    continue;
                }
            }
            job.started = true;
            if (job.priority === 0) this.waitingCurrentCount -= 1;
            this.active += 1;
            void Promise.resolve().then(() => {
                if (job.controller.signal.aborted) throw createSchedulerAbortError('字幕翻译已取消');
                return this.translate(job.source, job.controller.signal, job.identity);
            }).then(text => {
                if (job.controller.signal.aborted) job.reject(createSchedulerAbortError('字幕翻译已取消'));
                else job.resolve(text);
            }, (error) => {
                if (!job.controller.signal.aborted) this.discardQueuedOnFailure(error);
                job.reject(job.controller.signal.aborted ? createSchedulerAbortError('字幕翻译已取消') : error);
            }).finally(() => {
                this.active -= 1;
                if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
                this.pump();
            });
        }
    }
}
