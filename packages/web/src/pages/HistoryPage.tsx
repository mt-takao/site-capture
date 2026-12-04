import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { CrawlSummary } from '@site-capture/shared';
import { CrawlStatusBadge } from '../components/StatusBadge';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/format';
import styles from './HistoryPage.module.css';

// V-04: 撮影履歴（トップ）
export function HistoryPage() {
  const [crawls, setCrawls] = useState<CrawlSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const navigate = useNavigate();

  // 比較（2件）と一括削除（何件でも）に使う撮影を選ぶ
  const toggle = (id: number) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const load = () =>
    api
      .listCrawls()
      .then((list) => {
        setCrawls(list);
        // 消えた撮影は選択から外す
        setSelected((s) => s.filter((id) => list.some((c) => c.id === id)));
      })
      .catch((e: Error) => setError(e.message));

  const removeSelected = async () => {
    const running = crawls!.filter((c) => selected.includes(c.id) && c.status === 'running').length;
    const message =
      `選んだ ${selected.length} 件の撮影結果と画像をすべて削除します。元に戻せません。よろしいですか？` +
      (running > 0 ? `\n（撮影中の ${running} 件は削除せずに残します）` : '');
    if (!window.confirm(message)) return;
    setBusy(true);
    setNotice(null);
    try {
      const r = await api.deleteCrawls(selected);
      setNotice(
        `${r.deleted.length} 件を削除しました` +
          (r.skipped.length > 0 ? `。${r.skipped.length} 件は削除できませんでした（${[...new Set(r.skipped.map((x) => x.error))].join('、')}）` : ''),
      );
      await load();
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const compare = () => {
    // 古いほうを A（比べる元）、新しいほうを B（比べる先）にする
    const [a, b] = selected
      .map((id) => crawls!.find((c) => c.id === id)!)
      .sort((x, y) => x.createdAt.localeCompare(y.createdAt));
    navigate(`/compare?a=${a!.id}&b=${b!.id}`);
  };

  useEffect(() => {
    load();
    // 撮影中のものがあれば、件数を最新にするため定期的に読み直す
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <>
      <div className={styles.head}>
        <h1 className={styles.title}>撮影履歴</h1>
        <Link to="/new" className="btn btn-primary">
          新しく撮影
        </Link>
      </div>
      {error && <p className={styles.failed}>{error}</p>}
      {notice && (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      )}
      {crawls?.length === 0 && (
        <div className={styles.empty}>
          <p>まだ撮影していません。</p>
          <p>URLを1つ入れると、そのサイトのページを巡回して全部撮ります。</p>
          <Link to="/new" className="btn btn-primary">
            最初の撮影を始める
          </Link>
        </div>
      )}
      <div className={styles.grid}>
        {crawls?.map((c) => (
          <Link key={c.id} to={`/crawls/${c.id}`} className={`${styles.card} ${selected.includes(c.id) ? styles.cardSelected : ''}`}>
            <label
              className={styles.check}
              onClick={(e) => {
                // カードのリンクに飛ばず、選択だけを切り替える
                e.preventDefault();
                e.stopPropagation();
                toggle(c.id);
              }}
            >
              <input type="checkbox" checked={selected.includes(c.id)} readOnly aria-label={`${c.host}（${formatDateTime(c.createdAt)}）の撮影を選ぶ`} />
            </label>
            <div className={styles.thumb}>
              {c.thumbUrl ? <img src={c.thumbUrl} alt="" loading="lazy" /> : <div className={styles.thumbEmpty}>画像なし</div>}
            </div>
            <div className={styles.body}>
              <div className={styles.row}>
                <span className={styles.host}>{c.host}</span>
                <CrawlStatusBadge status={c.status} />
              </div>
              <span className={styles.url}>{c.startUrl}</span>
              <div className={styles.meta}>
                <span>{formatDateTime(c.createdAt)}</span>
                <span>{c.counts.done}ページ</span>
                {c.counts.failed > 0 && <span className={styles.failed}>失敗 {c.counts.failed}</span>}
                <span>{c.viewports.join(' / ')}px</span>
              </div>
            </div>
          </Link>
        ))}
      </div>
      {selected.length > 0 && (
        <div className={styles.compareBar} role="region" aria-label="選んだ撮影の操作">
          <span>
            {selected.length} 件を選びました
            {selected.length !== 2 && <span className={styles.hint}>（比較は2件を選んだときにできます）</span>}
          </span>
          <button type="button" className="btn btn-primary" disabled={selected.length !== 2 || busy} onClick={compare}>
            比較する
          </button>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={removeSelected}>
            削除
          </button>
          {crawls && selected.length < crawls.length && (
            <button type="button" className="btn" disabled={busy} onClick={() => setSelected(crawls.map((c) => c.id))}>
              すべて選ぶ
            </button>
          )}
          <button type="button" className="btn" disabled={busy} onClick={() => setSelected([])}>
            選択を解除
          </button>
        </div>
      )}
    </>
  );
}
