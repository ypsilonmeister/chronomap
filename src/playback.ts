import { store, ReadonlyAppState } from './app/store';
import { createIcons, Play, Pause } from 'lucide';

export type TimelineRange = { min: number; max: number };
export type TimelineMode = 'replay' | 'legacy';

/**
 * 従来の再生範囲（生存ノードの createdAt〜updatedAt と生存エッジの createdAt）。
 * 履歴インデックスの構築前と、構築に失敗したときのフォールバックに使う。
 */
export function legacyRangeFromState(state: ReadonlyAppState): TimelineRange | null {
  if (state.nodes.length === 0) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const node of state.nodes) {
    const created = new Date(node.createdAt).getTime();
    const updated = new Date(node.updatedAt).getTime();
    if (created < min) min = created;
    if (updated > max) max = updated;
  }
  for (const edge of state.edges) {
    const created = new Date(edge.createdAt).getTime();
    if (created < min) min = created;
    if (created > max) max = created;
  }
  return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
}

export class PlaybackManager {
  // DOM
  private slider: HTMLInputElement;
  private playBtn: HTMLButtonElement;
  private currentTimeText: HTMLSpanElement;
  private maxTimeText: HTMLSpanElement;
  private speedSelect: HTMLSelectElement;
  private modeBadge: HTMLElement | null;
  private targetDurationSeconds = 30;
  private lastFrameTime = 0;
  private animationFrameId: number | null = null;

  // 状態
  private minTime = 0;
  private maxTime = 0;
  private currentTime = 0;
  private isPlaying = false;

  constructor() {
    this.slider = document.getElementById('timeline-slider') as HTMLInputElement;
    this.playBtn = document.getElementById('play-btn') as HTMLButtonElement;
    this.currentTimeText = document.getElementById('current-time-text') as HTMLSpanElement;
    this.maxTimeText = document.getElementById('max-time-text') as HTMLSpanElement;
    this.speedSelect = document.getElementById('speed-select') as HTMLSelectElement;
    this.modeBadge = document.getElementById('timeline-mode-badge');
    this.targetDurationSeconds = parseInt(this.speedSelect.value, 10) || 30;

    this.initEvents();
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  // 対象ページの初期化（ページが変わったときだけ呼ぶ）。
  // 停止して右端（現在）に戻し、履歴インデックスの構築完了までは従来の範囲で動かす。
  public async initPage(pageId: string) {
    this.stop();
    const range = pageId ? legacyRangeFromState(store.getState()) : null;
    this.applyRange(range, 'legacy', true);
  }

  /**
   * 再生範囲を差し替える（履歴インデックスの構築完了時・同じページでデータ版が変わったとき）。
   * 右端（現在）を表示中なら新しい右端へ追従し、過去を表示中・再生中なら現在時刻を範囲内に収めて維持する。
   */
  public setRange(range: TimelineRange | null, mode: TimelineMode) {
    const atEnd = !this.isPlaying && store.getState().playbackTime === null;
    this.applyRange(range, mode, atEnd);
  }

  private applyRange(range: TimelineRange | null, mode: TimelineMode, snapToEnd: boolean) {
    this.updateModeBadge(range ? mode : null);

    if (!range) {
      if (this.isPlaying) this.pause();
      this.minTime = Date.now();
      this.maxTime = this.minTime;
      this.currentTime = this.maxTime;
      this.slider.disabled = true;
      this.playBtn.disabled = true;
      this.updateTimeDisplay();
      this.notifyTimeChange();
      return;
    }

    let { min: minMs, max: maxMs } = range;
    // 同一時刻だった場合のバッファ
    if (minMs === maxMs) {
      minMs -= 5000;
      maxMs += 5000;
    }

    this.slider.disabled = false;
    this.playBtn.disabled = false;
    this.minTime = minMs;
    this.maxTime = maxMs;
    this.slider.min = minMs.toString();
    this.slider.max = maxMs.toString();

    if (snapToEnd) {
      this.currentTime = maxMs;
    } else {
      this.currentTime = Math.min(Math.max(this.currentTime, minMs), maxMs);
    }
    this.slider.value = this.currentTime.toString();

    this.updateTimeDisplay();
    this.notifyTimeChange();
  }

  private updateModeBadge(mode: TimelineMode | null) {
    if (!this.modeBadge) return;
    const legacy = mode === 'legacy';
    this.modeBadge.hidden = !legacy;
    this.modeBadge.title = legacy
      ? 'このページには操作履歴がないため、作成時刻での絞り込みのみ再現します（テキスト・位置・写真は現在の内容）'
      : '';
  }

  // イベントリスナーの登録
  private initEvents() {
    // スライダーの手動ドラッグ
    this.slider.addEventListener('input', () => {
      this.currentTime = parseInt(this.slider.value, 10);
      this.updateTimeDisplay();
      this.notifyTimeChange();
    });

    // 再生ボタン
    this.playBtn.addEventListener('click', () => {
      if (this.isPlaying) {
        this.pause();
      } else {
        this.play();
      }
    });

    // 速度選択
    this.speedSelect.addEventListener('change', () => {
      this.targetDurationSeconds = parseInt(this.speedSelect.value, 10);
    });
  }

  // 再生開始
  public play() {
    if (this.isPlaying) return;

    if (this.currentTime >= this.maxTime) {
      this.currentTime = this.minTime;
      this.slider.value = this.minTime.toString();
    }

    this.isPlaying = true;
    this.lastFrameTime = performance.now();
    this.playBtn.innerHTML = '<i data-lucide="pause"></i>';
    this.playBtn.title = '一時停止';
    
    createIcons({ icons: { Pause } });

    const tick = (now: number) => {
      if (!this.isPlaying) return;

      const dt = (now - this.lastFrameTime) / 1000;
      this.lastFrameTime = now;

      // 仮想時間を進める
      const totalTimelineMs = this.maxTime - this.minTime;
      const virtualSpeed = totalTimelineMs > 0 ? totalTimelineMs / (this.targetDurationSeconds * 1000) : 1;
      this.currentTime += dt * 1000 * virtualSpeed;

      if (this.currentTime >= this.maxTime) {
        this.currentTime = this.maxTime;
        this.slider.value = this.maxTime.toString();
        this.stop(); // 自動停止
      } else {
        this.slider.value = this.currentTime.toString();
        this.updateTimeDisplay();
        this.notifyTimeChange();
        this.animationFrameId = requestAnimationFrame(tick);
      }
    };

    this.animationFrameId = requestAnimationFrame(tick);
  }

  // 一時停止
  public pause() {
    this.isPlaying = false;
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    this.playBtn.innerHTML = '<i data-lucide="play"></i>';
    this.playBtn.title = '自動再生';
    
    createIcons({ icons: { Play } });
  }

  // 停止
  public stop() {
    this.pause();
    this.currentTime = this.maxTime;
    this.slider.value = this.maxTime.toString();
    this.updateTimeDisplay();
    this.notifyTimeChange();
  }

  // 時間変更通知 (Storeへの書込み)
  private notifyTimeChange() {
    const isAtEnd = Math.abs(this.currentTime - this.maxTime) < 1000;
    const isoString = isAtEnd ? null : new Date(this.currentTime).toISOString();
    
    store.setPlaybackTime(isoString);
  }

  // 時刻表示テキストの更新
  private updateTimeDisplay() {
    if (this.minTime === this.maxTime) {
      this.currentTimeText.textContent = '--:--:--';
      this.maxTimeText.textContent = '--:--:--';
      return;
    }

    this.currentTimeText.textContent = this.formatTime(this.currentTime);
    this.maxTimeText.textContent = this.formatTime(this.maxTime);
  }

  private formatTime(timestamp: number): string {
    const d = new Date(timestamp);
    const h = d.getHours().toString().padStart(2, '0');
    const m = d.getMinutes().toString().padStart(2, '0');
    const s = d.getSeconds().toString().padStart(2, '0');
    return `${h}:${m}:${s}`;
  }
}
