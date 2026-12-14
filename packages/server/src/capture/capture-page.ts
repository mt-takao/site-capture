import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';
import { sessionStorageInitScript, type SessionStorageByOrigin } from '../auth/saved-state.js';
import { BlockedError, classifyRateLimited, detectBlocked, waitForRecovery } from './blocked.js';
import {
  DIALOG_SCROLLER_ATTR,
  describeImagesForDebug,
  expandFixedDialog,
  findClickTargets,
  fitDialogSpacer,
  findOpenDialog,
  openClickTarget,
  undoExpandFixedDialog,
  type OpenedDialog,
} from './click.js';
import { shotFileName } from './naming.js';
import {
  collectLinks,
  hideByText,
  HISTORY_HOOK_INIT_SCRIPT,
  injectCaptureStyles,
  runPageScript,
  TSX_COMPAT_INIT_SCRIPT,
} from './prepare.js';
import { findScrollTarget, scrollThrough } from './scroll.js';
import { StepTimer, TIMING, type TimingStats } from './timing.js';
import {
  overlayIframes,
  shootDocument,
  shootDocumentStitched,
  shootExpanded,
  shootStitched,
  STILL_MAX_MS,
  TILE_THRESHOLD_PX,
  undoShootModifications,
  waitUntilStill,
  type ShotResult,
} from './shoot.js';
import { DOM_OBSERVER_INIT_SCRIPT, NetworkTracker, waitForStable, type RateLimitedResponse } from './stabilize.js';
import { makeThumbnail } from './thumbnail.js';
import { collectFailedRequests, DEBUG, describeEmbedsForDebug } from './embed-debug.js';
import type { CaptureOptions, CapturePageResult, ClickTarget, ShotRecord, SiteSettings, Viewport } from './types.js';

// 設計書 6.1「1ページを撮る手順」

export class NotHtmlError extends Error {
  constructor(readonly contentType: string) {
    super(`not html: ${contentType}`);
    this.name = 'NotHtmlError';
  }
}

export class PageTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`page timeout: ${timeoutMs}ms`);
    this.name = 'PageTimeoutError';
  }
}

// 撮影セッション単位のブラウザコンテキストを作る。ログイン状態や Basic 認証は options で渡す。
// sessionStorage（保存したログイン状態の一部）は、ページのスクリプトより先に書き戻す
export async function createCaptureContext(
  browser: Browser,
  options: BrowserContextOptions = {},
  extra: { sessionStorage?: SessionStorageByOrigin } = {},
): Promise<BrowserContext> {
  const context = await browser.newContext({ deviceScaleFactor: 1, locale: 'ja-JP', ...options });
  await context.addInitScript(TSX_COMPAT_INIT_SCRIPT);
  await context.addInitScript(DOM_OBSERVER_INIT_SCRIPT);
  await context.addInitScript(HISTORY_HOOK_INIT_SCRIPT);
  if (extra.sessionStorage && Object.keys(extra.sessionStorage).length > 0) {
    await context.addInitScript(sessionStorageInitScript(extra.sessionStorage));
  }
  return context;
}

export type CapturePageInput = {
  context: BrowserContext;
  url: string;
  viewports: Viewport[];
  outDir: string; // 画像の保存先。サムネイルは outDir/.thumbs
  options: CaptureOptions;
  site: SiteSettings;
  // J-10: 指定すると、ページを開いた後にこの要素を押し、開いたダイアログ（なければ押した後のページ）を撮る
  click?: ClickTarget;
  log?: (message: string) => void;
  // 429 を返した通信があったときに、読み込んだページごとに全件を渡す（原因の調査用。ほかのサイトの 429 も含む）
  onRateLimited?: (report: RateLimitReport) => void;
  // 手順ごとの時間を集める先（SC_TIMING=1 のとき。capture/timing.ts）
  timing?: TimingStats;
};

export type RateLimitReport = {
  pageUrl: string;
  viewportWidth: number;
  responses: ReadonlyArray<RateLimitedResponse>;
  classify: ReturnType<typeof classifyRateLimited>;
};

// ページ側の再送で 429 が回復するのを待つ時間の上限
const RECOVERY_WAIT_MAX_MS = 10000;
// スクロールしながら1画面ずつ撮る方式（サイト設定 scrollStitch）では、1画面幅の上限を pageTimeoutMs のこの倍にする
const STITCH_TIMEOUT_FACTOR = 4;

type LoadedPage = {
  page: Page;
  network: NetworkTracker;
  status: number | null;
  waitTimedOut: boolean;
  viewportWidth: number;
  dialog: OpenedDialog | null; // 要素を押して開いたダイアログ
  failedRequests: string[]; // 原因を調べるための記録（SC_DEBUG=1 のときだけ集める）
};

export async function capturePage(input: CapturePageInput): Promise<CapturePageResult> {
  const { context, url, site, options, click } = input;
  const log = input.log ?? (() => {});
  // リンクはいちばん広い画面幅で集めるので、広い順に撮る（設計書 5.1）
  const viewports = [...input.viewports].sort((a, b) => b.width - a.width);
  await mkdir(join(input.outDir, '.thumbs'), { recursive: true });

  const result: CapturePageResult = { url, finalUrl: url, httpStatus: null, title: '', links: [], hasPasswordField: false, clickTargets: [], shots: [] };
  let loaded: LoadedPage | null = null;
  const report = (l: LoadedPage | null) => {
    const responses = l?.network.rateLimitedResponses() ?? [];
    if (!l || responses.length === 0 || !input.onRateLimited) return;
    input.onRateLimited({ pageUrl: url, viewportWidth: l.viewportWidth, responses, classify: classifyRateLimited(url, responses) });
  };
  // ページを開く前に作り、開くたびに入れ替える（タイムアウトで loaded に入る前に失敗しても、記録を渡せるように）
  const opened: NetworkTracker[] = [];
  try {
    for (const [i, vp] of viewports.entries()) {
      const timer = new StepTimer();
      // スクロールしながら1画面ずつ撮る方式は時間がかかるので、上限を長くする
      // # の後ろで画面が切り替わるサイト（サイト設定 hashRoutes）の # 付きのページは、詳細をダイアログで開く作りが多い。
      // 開いているダイアログがあれば、押して開いたときと同じく、ダイアログを下までのばして撮る（2026-12-15、ポートフォリオサイトで1画面分しか写らなかった）
      const hashPage = !click && site.hashRoutes === true && new URL(url).hash.length > 1;
      const timeoutMs = site.scrollStitch ? options.pageTimeoutMs * STITCH_TIMEOUT_FACTOR : options.pageTimeoutMs;
      const shot = await withTimeout(timeoutMs, async () => {
        if (site.reloadPerViewport || !loaded) {
          if (loaded) {
            report(loaded);
            await loaded.page.close();
          }
          loaded = await loadPage(context, url, vp, site, options, log, opened, timer);
          if (click) {
            loaded.dialog = await openClickTarget(loaded.page, click);
            if (!loaded.dialog) log(`要素を押してもダイアログが見つからなかったため、押した後のページ全体を撮ります: ${click.label}（${url}）`);
            const stable = await waitForStable(loaded.page, loaded.network, options);
            loaded.waitTimedOut ||= stable.timedOut;
            // 開いた直後は、画像が読み込まれておらず中身がまだ伸びていないことがある。落ち着いてから、スクロールする要素を探し直す
            if (loaded.dialog) loaded.dialog = await findOpenDialog(loaded.page);
            timer.mark('要素を押す');
          } else if (hashPage) {
            loaded.dialog = await findOpenDialog(loaded.page);
          }
        } else {
          // 1回の読み込みで画面幅を切り替えながら撮る（アクセス制限の厳しいサイト向け）
          await undoShootModifications(loaded.page);
          if (click || hashPage) await undoExpandFixedDialog(loaded.page);
          await loaded.page.setViewportSize(vp);
          const stable = await waitForStable(loaded.page, loaded.network, options);
          loaded.waitTimedOut = stable.timedOut;
          loaded.viewportWidth = vp.width;
          // 画面幅が変わるとダイアログの大きさも変わるので、スクロールする要素を探し直す
          if ((click || hashPage) && loaded.dialog) loaded.dialog = await findOpenDialog(loaded.page);
          timer.mark('画面幅の切り替え');
        }
        const shot = await shootViewport(loaded, url, vp, input.outDir, site, options, log, timer, click?.no);
        if (DEBUG) {
          const lines = [...(await describeEmbedsForDebug(loaded.page)), `失敗・エラーの通信 ${loaded.failedRequests.length} 件`, ...loaded.failedRequests.map((l) => `  ${l}`)];
          console.log(`[埋め込みの調査] ${url}${click ? ` #click-${click.no} ${click.label}` : ''}（${vp.width}px）\n${lines.map((l) => `  ${l}`).join('\n')}`);
        }
        if (i === 0) {
          result.httpStatus = loaded.status;
          result.finalUrl = loaded.page.url();
          if (click) {
            // 押して撮ったページは、ダイアログの名前（なければ押した要素の名前）を題名にする。リンクはたどらない
            // ダイアログがなく、URL だけが変わった（SPA の詳細画面に切り替わった）場合は、ページの題名を使う
            const routed = loaded.page.url().split('#')[0] !== url.split('#')[0];
            result.title = loaded.dialog?.title || (routed ? await loaded.page.title() : '') || click.label;
          } else {
            result.title = (hashPage && loaded.dialog?.title) || (await loaded.page.title());
            // 末尾までスクロールして撮り終えた後に集める。スクロールで初めて描画されるリンク（フッターなど）も拾うため
            result.links = await collectLinks(loaded.page);
            result.hasPasswordField = await hasVisiblePasswordField(loaded.page);
            result.clickTargets = await findClickTargets(
              loaded.page,
              site.clickSelectors ?? [],
              site.clickByText ?? [],
              site.clickImages ?? false,
              site.maxClicksPerPage,
            );
            if (site.clickImages && !result.clickTargets.some((t) => t.images)) {
              log(`押せる画像が見つかりませんでした（${url}）。画像の様子をターミナルに出しました`);
              console.log(`[押せる画像の調査] ${url}\n${(await describeImagesForDebug(loaded.page)).map((l) => `  ${l}`).join('\n') || '  （大きな画像は見つかりませんでした）'}`);
            }
          }
        }
        timer.mark('リンク集め');
        return shot;
      });
      if (TIMING) console.log(`[時間] ${url}${click ? ` #click-${click.no}` : ''}（${vp.width}px） ${timer.format()}`);
      input.timing?.addTimer(timer);
      result.shots.push(shot);
    }
  } finally {
    const last = loaded as LoadedPage | null;
    if (last) report(last);
    else if (opened.length > 0 && input.onRateLimited) {
      // ページ本体が 429 などで loadPage の途中で失敗した場合
      const responses = opened.at(-1)!.rateLimitedResponses();
      if (responses.length > 0) {
        input.onRateLimited({ pageUrl: url, viewportWidth: viewports[0]!.width, responses, classify: classifyRateLimited(url, responses) });
      }
    }
    await last?.page.close().catch(() => {});
  }
  return result;
}

// ①〜⑥: ページを開き、描画が落ち着いて撮影前スクリプトを実行し終えるまで
async function loadPage(
  context: BrowserContext,
  url: string,
  vp: Viewport,
  site: SiteSettings,
  options: CaptureOptions,
  log: (message: string) => void,
  opened: NetworkTracker[],
  timer: StepTimer,
): Promise<LoadedPage> {
  const page = await context.newPage();
  await page.setViewportSize(vp);
  timer.mark('タブを開く');
  const network = new NetworkTracker(page);
  opened.push(network);
  const failedRequests = DEBUG ? collectFailedRequests(page) : [];
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: options.pageTimeoutMs }).catch((e) => {
    // PDF や ZIP などはブラウザがダウンロードとして扱い、ページとして開けない
    if (e instanceof Error && e.message.includes('Download is starting')) throw new NotHtmlError('download');
    throw e;
  });
  timer.mark('ページを開く');
  const status = response?.status() ?? null;
  // Basic 認証の入力がない・違うときは、HTML ではない 401 の応答が返る。「HTML ではない」と飛ばすと理由が分からないので、失敗として知らせる
  if (status === 401) throw new Error('認証が必要です（401）。Basic 認証のユーザー名とパスワードを入れて撮り直してください');
  const contentType = (await response?.headerValue('content-type')) ?? '';
  if (contentType && !/text\/html|application\/xhtml\+xml/i.test(contentType)) throw new NotHtmlError(contentType);

  const styled = await injectCaptureStyles(page, { hideSelectors: site.hideSelectors, disableAnimations: options.disableAnimations });
  // 隠す要素とアニメーション停止は「あると良い」処理なので、差し込めなくても撮影は続ける
  if (!styled) log(`撮る前に隠す要素とアニメーション停止の CSS を差し込めませんでした（撮影は続けます）: ${url}`);
  if (site.waitForSelector) {
    await page.waitForSelector(site.waitForSelector, { timeout: options.maxWaitMs }).catch(() => {
      log(`待機対象の要素が表示されませんでした: ${site.waitForSelector}`);
    });
  }
  timer.mark('CSSの差し込み');
  let stable = await waitForStable(page, network, options);
  timer.mark('落ち着くまで待つ');
  if (TIMING && stable.elapsedMs > 2000) {
    const held = Object.entries(stable.heldMs).map(([k, ms]) => `${k} ${ms}ms`).join(', ');
    console.log(`[時間]   落ち着くまで待つ（${stable.elapsedMs}ms）の内訳 ${url}: ${held}${stable.heldBy.length ? `\n${stable.heldBy.slice(0, 8).map((r) => `    待たせた通信: ${r}`).join('\n')}` : ''}`);
  }
  // ここではロボット確認とページ本体の制限だけを見る。API などの 429 は、ページ側の再送で回復することがあるので撮影の直前まで待つ
  const blocked = await detectBlocked(page, status, network, { includePartial: false });
  if (blocked) {
    await page.close().catch(() => {});
    throw blocked;
  }

  const scripts = [site.beforeCaptureScript, options.expandToggles ? site.expandTogglesScript : undefined].filter(
    (s): s is string => !!s,
  );
  for (const script of scripts) await runPageScript(page, script);
  if (scripts.length > 0) stable = await waitForStable(page, network, options);
  timer.mark('撮影前スクリプト');

  return { page, network, status, waitTimedOut: stable.timedOut, viewportWidth: vp.width, dialog: null, failedRequests };
}

// ⑦〜⑩: スクロール領域を見つけ、末尾まで描画させてから撮る
async function shootViewport(
  loaded: LoadedPage,
  url: string,
  vp: Viewport,
  outDir: string,
  site: SiteSettings,
  options: CaptureOptions,
  log: (message: string) => void,
  timer: StepTimer,
  clickNo?: number,
): Promise<ShotRecord> {
  const { page, network, dialog } = loaded;
  await hideByText(page, site.hideByText);
  // 画面に固定されたダイアログは、ページではなくダイアログの中をスクロールして撮る（設計書 6.6）
  const fixedDialog = dialog?.fixed ? dialog : null;
  const target = fixedDialog
    ? fixedDialog.scrollable
      ? await findScrollTarget(page, `[${DIALOG_SCROLLER_ATTR}]`)
      : null
    : await findScrollTarget(page, site.scrollContainerSelector);
  timer.mark('スクロール先を探す');
  if (target) await scrollThrough(page, target);
  timer.mark('末尾までスクロール');
  const settled = await waitForStable(page, network, { ...options, quietWindowMs: Math.min(500, options.quietWindowMs) });
  timer.mark('スクロール後の待ち');
  // スクロールで新しく描画された要素にも隠す処理をかける
  await hideByText(page, site.hideByText);
  // 先頭に戻した後も動いている要素（スクロールに追いつく中身、戻ってくる画像など）が止まるまで待つ（設計書 6.1 ⑨）
  const still = await waitUntilStill(page, { ignoreMedia: true });
  timer.mark('画面が止まるまで待つ');
  if (TIMING && !still.still) console.log(`[時間]   画面が止まりきらないまま撮影へ進みました（${STILL_MAX_MS}ms）: ${url}（${vp.width}px）`);
  await page.waitForTimeout(options.extraWaitMs);
  timer.mark('撮影前の追加待ち');

  const recoveryWaitMs = Math.min(RECOVERY_WAIT_MAX_MS, options.maxWaitMs);
  await waitForRecovery(page, network, recoveryWaitMs);
  const blocked = await detectBlocked(page, loaded.status, network, { includePartial: true });
  if (blocked) throw blocked;
  timer.mark('制限の確認');

  const fileName = shotFileName(url, vp.width, clickNo);
  const filePath = join(outDir, fileName);
  let shot: ShotResult;
  let fellBack = false;
  if (!target) {
    // スクロールしない固定のダイアログは、見えている画面をそのまま撮る
    await page.screenshot({ path: filePath, animations: 'disabled' });
    shot = { method: 'fullpage', width: vp.width, height: vp.height, tiles: 1 };
  } else if (fixedDialog && target.kind === 'element') {
    // 固定のダイアログは、ページの中に置き直して伸ばしてから撮る。伸びきらなければつなぎ合わせ方式で撮る
    let height = await expandFixedDialog(page);
    if (height != null) {
      // 背景を暗くする幕（::backdrop など）は画面の高さにしか広がらないので、撮る間だけ画面をダイアログの高さまで伸ばす
      const resize = height > vp.height && height <= TILE_THRESHOLD_PX;
      if (resize) {
        await page.setViewportSize({ width: vp.width, height });
        await page.waitForTimeout(200);
        // 画面を伸ばすとダイアログの位置や高さが変わることがあるので測り直し、伸びた分だけ画面も伸ばし直す
        const refit = (await fitDialogSpacer(page)) ?? height;
        if (refit > height && refit <= TILE_THRESHOLD_PX) await page.setViewportSize({ width: vp.width, height: refit });
        height = refit;
      }
      // ページ側がスクロール位置を戻すことがあるので、撮る直前に先頭へ戻す
      await page.evaluate(() => window.scrollTo(0, 0));
      shot = { ...(await shootDocument(page, filePath, height)), method: 'expand' };
      if (resize) await page.setViewportSize(vp);
    } else {
      log(`ダイアログを伸ばして撮れなかったため、つなぎ合わせ方式に切り替えます（${vp.width}px）`);
      fellBack = true;
      await undoExpandFixedDialog(page);
      shot = await shootStitched(page, target, filePath, undefined, true);
    }
  } else if (target.kind === 'document') {
    // スクロールに合わせて表示が変わるページは、スクロールしながら1画面ずつ撮ってつなぐ（サイト設定 scrollStitch）
    shot = site.scrollStitch ? await shootDocumentStitched(page, filePath) : await shootDocument(page, filePath);
  } else {
    const expanded = await shootExpanded(page, target, filePath);
    if (expanded) {
      shot = expanded;
    } else {
      // 展開できなかったら書き換えを戻し、つなぎ合わせ方式で撮る
      log(`展開方式で撮れなかったため、つなぎ合わせ方式に切り替えます（${vp.width}px）`);
      fellBack = true;
      await undoShootModifications(page);
      const retarget = await findScrollTarget(page, site.scrollContainerSelector);
      shot =
        retarget.kind === 'element' ? await shootStitched(page, retarget, filePath) : await shootDocument(page, filePath);
    }
  }

  timer.mark('撮影と保存');
  // 別のサイトを埋め込んだ iframe が白く写らないよう、iframe ごとに撮り直して重ねる（つなぎ合わせ方式は座標が違うので除く）
  if (shot.method !== 'stitch') {
    const overlaid = await overlayIframes(page, filePath).catch((e: Error) => {
      log(`埋め込み（iframe）を重ねられませんでした（${vp.width}px）: ${e.message.split('\n')[0]}`);
      return 0;
    });
    if (DEBUG && overlaid > 0) console.log(`[埋め込みの調査] iframe ${overlaid} 個を重ねました（${vp.width}px）`);
  }

  timer.mark('iframeの重ね撮り');
  // 撮っている最中に同じサイトの通信が制限され、回復しなかった場合は、欠けた画像を残さない（設計書 5.5）
  if ((await waitForRecovery(page, network, recoveryWaitMs)) > 0) {
    await rm(filePath, { force: true });
    const after = await detectBlocked(page, loaded.status, network, { includePartial: true });
    throw after ?? new BlockedError('partially-rate-limited', null);
  }

  const thumbPath = join(outDir, '.thumbs', fileName.replace(/\.png$/, '.webp'));
  timer.mark('制限の確認');
  await makeThumbnail(filePath, thumbPath);
  timer.mark('サムネイル');
  return {
    viewportWidth: vp.width,
    filePath,
    thumbPath,
    imageWidth: shot.width,
    imageHeight: shot.height,
    method: shot.method,
    fellBackToStitch: fellBack,
    waitTimedOut: loaded.waitTimedOut || settled.timedOut,
  };
}

// 見えているパスワードの入力欄があるか。同じ URL のままログイン画面を出すサイト（転送しない）でも気づけるようにする
async function hasVisiblePasswordField(page: Page): Promise<boolean> {
  return page
    .evaluate(() =>
      Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]')).some((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      }),
    )
    .catch(() => false);
}

async function withTimeout<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PageTimeoutError(ms)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
