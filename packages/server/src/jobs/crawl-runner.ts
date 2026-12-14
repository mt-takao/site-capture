import type { Browser, BrowserContext, BrowserContextOptions } from 'playwright';
import { BlockedError } from '../capture/blocked.js';
import { capturePage, createCaptureContext, NotHtmlError, PageTimeoutError } from '../capture/capture-page.js';
import { HostGate, withRateLimitRetry } from '../capture/host-gate.js';
import { formatRateLimitReport } from '../capture/rate-limit-log.js';
import { TIMING, TimingStats } from '../capture/timing.js';
import type { SiteSettingsItem } from '@site-capture/shared';
import type { SessionStorageByOrigin } from '../auth/saved-state.js';
import { viewportForWidth, type ClickTarget } from '../capture/types.js';
import { ClickNavigatedError, ClickTargetNotFoundError } from '../capture/click.js';
import { contextFetchText } from '../crawler/fetch-text.js';
import { normalizeUrl } from '../crawler/normalize.js';
import { loadRobots, type RobotsRules } from '../crawler/robots.js';
import { Sampler, groupKey } from '../crawler/sampling.js';
import { checkScope, isSameSite } from '../crawler/scope.js';
import { loadSitemapUrls } from '../crawler/sitemap.js';
import type { CrawlEvent, CrawlSettings, SkipReason } from '../crawler/types.js';
import type { CrawlStatus, Store } from '../db/store.js';
import { resolveSiteSettings } from '../presets/index.js';

// 設計書 5.1「処理の流れ」: 1つの撮影セッション（起点URLから巡回して全ページを撮る）を実行する

// click: 要素を押してから撮るページ（J-10）
type QueueItem = { pageId: number; url: string; depth: number; click?: ClickTarget };

class StoppedError extends Error {}

export type CrawlRunnerInput = {
  store: Store;
  browser: Browser;
  contextOptions?: BrowserContextOptions; // ログイン状態・Basic 認証（M4）
  sessionStorage?: SessionStorageByOrigin; // 保存したログイン状態のうち sessionStorage の分
} & (
  | { settings: CrawlSettings; outputDir: string } // 新しく撮る
  | { resumeCrawlId: number } // S-08: 既存の撮影セッションの撮影待ちのページを撮り直す
);

export class CrawlRunner {
  readonly crawlId: number;
  private readonly store: Store;
  private readonly settings: CrawlSettings;
  private readonly site: SiteSettingsItem;
  private readonly outputDir: string;
  private readonly resuming: boolean;
  private listeners: Array<(e: CrawlEvent) => void> = [];
  private queue: QueueItem[] = [];
  private admitted = 0;
  private sampler: Sampler;
  private robots: RobotsRules | null = null;
  private readonly timing = new TimingStats(); // SC_TIMING=1 のときだけ使う（capture/timing.ts）
  private stopping = false;
  private stopSignal: Promise<void>;
  private resolveStop!: () => void;

  constructor(private readonly input: CrawlRunnerInput) {
    this.store = input.store;
    if ('resumeCrawlId' in input) {
      // 撮り直しでは、最初に撮ったときの設定とサイト設定をそのまま使う
      const row = this.store.getCrawl(input.resumeCrawlId);
      if (!row) throw new Error(`撮影セッション #${input.resumeCrawlId} が見つかりません`);
      this.crawlId = row.id;
      this.settings = JSON.parse(row.settings_json) as CrawlSettings;
      this.site = row.site_settings_json
        ? (JSON.parse(row.site_settings_json) as SiteSettingsItem)
        : resolveSiteSettings(this.store, this.settings);
      this.outputDir = row.output_dir;
      this.resuming = true;
    } else {
      this.settings = input.settings;
      this.site = resolveSiteSettings(this.store, input.settings);
      this.outputDir = input.outputDir;
      this.resuming = false;
      this.crawlId = this.store.createCrawl(input.settings, input.outputDir, this.site);
    }
    this.sampler = new Sampler(this.settings.sampling);
    this.stopSignal = new Promise((resolve) => (this.resolveStop = resolve));
  }

  get siteSettings(): SiteSettingsItem {
    return this.site;
  }

  subscribe(listener: (e: CrawlEvent) => void): () => void {
    this.listeners.push(listener);
    return () => (this.listeners = this.listeners.filter((l) => l !== listener));
  }

  // 撮影中のページは撮り終えてから止まる。新しいページには進まない（V-01）
  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.resolveStop();
  }

  async run(): Promise<CrawlStatus> {
    const { settings, store } = this;
    store.updateCrawlStatus(this.crawlId, 'running');
    let context: BrowserContext | null = null;
    let status: CrawlStatus = 'done';
    let errorMessage: string | null = null;
    try {
      context = await createCaptureContext(this.input.browser, this.input.contextOptions, { sessionStorage: this.input.sessionStorage });
      const fetchText = contextFetchText(context);
      this.robots = await loadRobots(settings.startUrl, fetchText);

      // サイト設定（プリセット）はアクセスを控えめにする方向にだけ効かせる
      let intervalMs = Math.max(settings.intervalMs, this.site.intervalMs ?? 0);
      const concurrency = Math.max(1, Math.min(settings.concurrency, this.site.concurrency ?? Infinity));
      if (settings.respectRobotsTxt && this.robots.crawlDelaySec) {
        intervalMs = Math.max(intervalMs, this.robots.crawlDelaySec * 1000);
      }
      const gate = new HostGate(intervalMs, Date.now, (ms) => this.interruptibleSleep(ms));

      if (this.resuming) {
        this.restoreQueue();
      } else {
        this.enqueue(settings.startUrl, 0, null);
        if (settings.useSitemap) {
          const urls = await loadSitemapUrls(settings.startUrl, this.robots.sitemaps, fetchText);
          for (const url of urls) this.enqueue(url, 1, null);
        }
      }

      const workersStartedAt = Date.now();
      await this.runWorkers(context, gate, concurrency);
      if (TIMING) {
        const sec = (Date.now() - workersStartedAt) / 1000;
        const done = this.store.listPages(this.crawlId).filter((p) => p.status === 'done').length;
        console.log(
          [
            `[時間] 撮影 #${this.crawlId} の手順ごとの時間（同時に ${concurrency} ページ、アクセス間隔 ${intervalMs}ms）`,
            `  撮り終えたページ ${done} 件 / 全体 ${sec.toFixed(1)}秒 / 1ページあたり ${(sec / Math.max(done, 1)).toFixed(1)}秒`,
            ...this.timing.summary(),
          ].join('\n'),
        );
      }
      status = this.stopping ? 'stopped' : 'done';
    } catch (e) {
      status = 'error';
      errorMessage = e instanceof Error ? e.message : String(e);
    } finally {
      await context?.close().catch(() => {});
      store.refreshCrawlCounts(this.crawlId);
      store.updateCrawlStatus(this.crawlId, status, errorMessage);
      this.emit({ type: 'crawl-finished', status });
    }
    return status;
  }

  // 撮り直し: 撮影待ちのページをキューに戻す。最大ページ数と間引きの数え方も、撮影済みのページから引き継ぐ
  private restoreQueue(): void {
    for (const p of this.store.listPages(this.crawlId)) {
      if (p.status === 'skipped') continue;
      const click = p.click_json ? (JSON.parse(p.click_json) as ClickTarget) : undefined;
      // 押して撮るページは、最大ページ数と間引きの数に入れない（元のページの一部として扱う）
      if (!click) {
        this.admitted++;
        this.sampler.admit(p.normalized_url);
      }
      if (p.status === 'queued') this.queue.push({ pageId: p.id, url: p.url, depth: p.depth, click });
    }
  }

  private async runWorkers(context: BrowserContext, gate: HostGate, concurrency: number): Promise<void> {
    let inFlight = 0;
    // 待っているワーカー全員を起こす（キューが増えたか、全員の撮影が終わったかを確かめさせる）
    let waiters: Array<() => void> = [];
    const wakeAll = () => {
      const ws = waiters;
      waiters = [];
      for (const w of ws) w();
    };
    const worker = async () => {
      while (!this.stopping) {
        const item = this.queue.shift();
        if (!item) {
          // ほかのワーカーが撮影中なら、その結果で新しいページが増えるかもしれないので待つ
          if (inFlight === 0) break;
          await Promise.race([new Promise<void>((r) => waiters.push(r)), this.stopSignal]);
          continue;
        }
        inFlight++;
        try {
          await this.processPage(context, gate, item);
        } finally {
          inFlight--;
          wakeAll();
        }
      }
      wakeAll();
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
  }

  private async processPage(context: BrowserContext, gate: HostGate, item: QueueItem): Promise<void> {
    const { store, settings } = this;
    store.setPageStatus(item.pageId, 'capturing');
    this.emit({ type: 'page-started', pageId: item.pageId });
    const host = new URL(item.url).hostname;
    const gateWaitFrom = Date.now();
    try {
      const result = await withRateLimitRetry(
        gate,
        host,
        async () => {
          if (this.stopping) throw new StoppedError();
          if (TIMING) this.timing.add('アクセス間隔の待ち', Date.now() - gateWaitFrom);
          return capturePage({
            context,
            url: item.url,
            viewports: settings.viewports.map(viewportForWidth),
            outDir: this.outputDir,
            options: settings.capture,
            site: this.site,
            click: item.click,
            log: (message) => this.emit({ type: 'warning', message }),
            onRateLimited: (report) => console.log(formatRateLimitReport(report, `#${this.crawlId} `)),
            timing: TIMING ? this.timing : undefined,
          });
        },
        ({ error, waitSec }) =>
          this.emit({
            type: 'warning',
            message: `アクセス制限（${error.reason}）のため ${waitSec}秒待機中: ${item.url}${error.summary ? `（${error.summary}）` : ''}`,
          }),
      );
      store.completePage(item.pageId, result);
      for (const s of result.shots) this.emit({ type: 'shot-done', pageId: item.pageId, width: s.viewportWidth, thumbPath: s.thumbPath });
      this.emit({ type: 'page-done', pageId: item.pageId, waitTimedOut: result.shots.some((s) => s.waitTimedOut) });

      if (item.click) return;
      if (item.depth === 0) this.warnIfLoginScreen(item.url, result.finalUrl, result.hasPasswordField);
      this.enqueueClickTargets(item, result.clickTargets);

      // 転送された先が範囲外（外部サイト）なら、そのページのリンクはたどらない
      const finalHost = new URL(result.finalUrl).hostname;
      if (isSameSite(finalHost, new URL(settings.startUrl).hostname, settings.includeSubdomains)) {
        for (const link of result.links) this.enqueue(link, item.depth + 1, item.pageId);
      }
    } catch (e) {
      if (e instanceof StoppedError) {
        store.setPageStatus(item.pageId, 'queued');
      } else if (e instanceof ClickTargetNotFoundError || e instanceof ClickNavigatedError) {
        const message = e instanceof ClickTargetNotFoundError ? '押す要素が見つかりませんでした（ページの作りが変わった可能性があります）' : e.message;
        store.setPageStatus(item.pageId, 'failed', { errorMessage: message });
        this.emit({ type: 'page-failed', pageId: item.pageId, error: message });
      } else if (e instanceof NotHtmlError) {
        this.skip(item.pageId, 'not-html');
      } else {
        const message =
          e instanceof BlockedError
            ? `アクセス制限（${e.reason}）${e.summary ? ` ${e.summary}` : ''}`
            : e instanceof PageTimeoutError
              ? `タイムアウト（${e.timeoutMs / 1000}秒）`
              : shortenError(e instanceof Error ? e.message.split('\n')[0]! : String(e));
        store.setPageStatus(item.pageId, 'failed', { errorMessage: message });
        this.emit({ type: 'page-failed', pageId: item.pageId, error: message });
      }
    } finally {
      store.refreshCrawlCounts(this.crawlId);
    }
  }

  // 設計書 5.3: 範囲判定 → 重複判定 → robots.txt → 間引き → 最大ページ数 の順に判定してキューに入れる
  private enqueue(rawUrl: string, depth: number, fromPageId: number | null): void {
    const { settings, store } = this;
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return;
    }
    const keepHash = this.site.hashRoutes === true;
    if (!keepHash || url.hash.length <= 1) url.hash = '';
    if (!settings.keepQueryParams) url.search = '';
    if (checkScope(url.href, settings)) return;
    if (settings.maxDepth != null && depth > settings.maxDepth) return;
    const normalized = normalizeUrl(url.href, { ...settings, keepHash });
    if (store.hasPage(this.crawlId, normalized)) return;

    let skipReason: SkipReason | null = null;
    if (settings.respectRobotsTxt && this.robots && !this.robots.isAllowed(url.href)) skipReason = 'robots';
    else if (this.admitted >= settings.maxPages) skipReason = 'max-pages';
    else if (!this.sampler.admit(normalized)) skipReason = 'sampling';

    const pageId = store.insertPage({
      crawlId: this.crawlId,
      url: url.href,
      normalizedUrl: normalized,
      path: new URL(normalized).pathname,
      groupKey: groupKey(normalized),
      depth,
      foundFromPageId: fromPageId,
      status: skipReason ? 'skipped' : 'queued',
      skipReason,
    });
    if (pageId == null) return;
    this.emit({ type: 'page-found', pageId, url: url.href, depth });
    if (skipReason) {
      this.emit({ type: 'page-skipped', pageId, reason: skipReason });
      // 起点のページが robots.txt で禁止されていると、何も撮らずに終わる。理由と撮る方法が分かるように知らせる
      if (skipReason === 'robots' && depth === 0 && fromPageId == null) {
        this.emit({
          type: 'warning',
          message:
            '起点のページがサイトの robots.txt で禁止されているため、開かずに飛ばしました。' +
            '撮影の許可がある場合は、撮影設定の「robots.txt で禁止されたページは撮らない」を外して撮り直してください。',
        });
      }
      return;
    }
    this.admitted++;
    this.queue.push({ pageId, url: url.href, depth });
  }

  // J-10: 押して撮る要素を、元のページの子として撮影待ちに入れる。
  // 同じ URL を撮り直したときに重ならないよう、正規化URL に #click-<番号> を付けて区別する
  private enqueueClickTargets(item: QueueItem, targets: ClickTarget[]): void {
    const normalized = normalizeUrl(item.url, { ...this.settings, keepHash: this.site.hashRoutes === true });
    const { pathname } = new URL(normalized);
    for (const target of targets) {
      const pageId = this.store.insertPage({
        crawlId: this.crawlId,
        url: item.url,
        normalizedUrl: `${normalized}#click-${target.no}`,
        path: pathname,
        groupKey: groupKey(normalized),
        depth: item.depth,
        foundFromPageId: item.pageId,
        status: 'queued',
        click: target,
      });
      if (pageId == null) continue;
      this.emit({ type: 'page-found', pageId, url: item.url, depth: item.depth });
      this.queue.push({ pageId, url: item.url, depth: item.depth, click: target });
    }
  }

  // 設計書 7.1: 起点ページにログイン画面が写っていそうなら、ログインが切れている（または保存できていない）可能性を知らせる。
  // ログイン画面に転送された場合と、転送されずに同じ URL のままパスワードの入力欄が出ている場合の2つを見る
  private warnIfLoginScreen(url: string, finalUrl: string, hasPasswordField: boolean): void {
    const hint = this.settings.authProfileId
      ? 'ログイン状態が切れているか、保存できていない可能性があります。設定画面で作り直してください'
      : 'ログインが必要なサイトの場合は、ログイン状態を選んで撮影してください';
    const looksLikeLogin = (u: string) => /(log-?in|sign-?in|auth)/i.test(new URL(u).pathname);
    if (finalUrl !== url && looksLikeLogin(finalUrl) && !looksLikeLogin(url)) {
      this.emit({ type: 'warning', message: `起点のページがログイン画面（${finalUrl}）に転送されました。${hint}` });
    } else if (hasPasswordField) {
      this.emit({ type: 'warning', message: `起点のページにパスワードの入力欄があり、ログイン画面が写っている可能性があります（${finalUrl}）。${hint}` });
    }
  }

  private skip(pageId: number, reason: SkipReason): void {
    this.store.setPageStatus(pageId, 'skipped', { skipReason: reason });
    this.emit({ type: 'page-skipped', pageId, reason });
  }

  private async interruptibleSleep(ms: number): Promise<void> {
    await Promise.race([new Promise((r) => setTimeout(r, ms)), this.stopSignal]);
  }

  private emit(e: CrawlEvent): void {
    if (e.type === 'warning') this.store.addCrawlWarning(this.crawlId, e.message);
    for (const l of this.listeners) l(e);
  }
}

// エラーの文面が長すぎると画面が読みにくいので切り詰める（CSP の一覧がそのまま入るなど）
const MAX_ERROR_LENGTH = 300;
function shortenError(message: string): string {
  return message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH)}…` : message;
}
