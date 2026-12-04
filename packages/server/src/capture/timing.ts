// 撮影の手順ごとの時間を測る（環境変数 SC_TIMING=1 のときだけ記録を出す）。
// どこに時間がかかっているかを調べ、速くする手立てを決めるために使う

export const TIMING = process.env.SC_TIMING === '1';

// 1つのページ・1つの画面幅の手順を順に測る。mark を呼ぶと、前の mark からの時間をその手順の時間として記録する
export class StepTimer {
  private last = Date.now();
  private readonly startedAt = this.last;
  readonly steps: Array<[name: string, ms: number]> = [];

  mark(name: string): void {
    const now = Date.now();
    this.steps.push([name, now - this.last]);
    this.last = now;
  }

  totalMs(): number {
    return this.last - this.startedAt;
  }

  format(): string {
    return this.steps.map(([n, ms]) => `${n} ${ms}`).join(' / ') + ` / 合計 ${this.totalMs()}ms`;
  }
}

// 撮影全体の手順ごとの時間を集める。撮り終えたときに、手順ごとの合計・平均・最大を書き出す
export class TimingStats {
  private readonly byStep = new Map<string, number[]>();

  add(name: string, ms: number): void {
    const list = this.byStep.get(name) ?? [];
    list.push(ms);
    this.byStep.set(name, list);
  }

  addTimer(timer: StepTimer): void {
    for (const [name, ms] of timer.steps) this.add(name, ms);
    this.add('（1画面幅の合計）', timer.totalMs());
  }

  summary(): string[] {
    const rows = [...this.byStep.entries()].map(([name, list]) => {
      const sum = list.reduce((a, b) => a + b, 0);
      return { name, n: list.length, sum, avg: Math.round(sum / list.length), max: Math.max(...list) };
    });
    const total = rows.filter((r) => !r.name.startsWith('（')).reduce((a, r) => a + r.sum, 0) || 1;
    return rows.map(
      (r) =>
        `  ${padDisplay(r.name, 24)} 回数 ${String(r.n).padStart(4)}  平均 ${String(r.avg).padStart(6)}ms  最大 ${String(r.max).padStart(6)}ms` +
        (r.name.startsWith('（') ? '' : `  割合 ${String(Math.round((r.sum / total) * 100)).padStart(3)}%`),
    );
  }
}

// 全角の文字を幅2として数え、右を半角の空白で埋める（ターミナルで列をそろえるため）
function padDisplay(text: string, width: number): string {
  const w = [...text].reduce((n, c) => n + (c.charCodeAt(0) < 0x80 ? 1 : 2), 0);
  return text + ' '.repeat(Math.max(0, width - w));
}
