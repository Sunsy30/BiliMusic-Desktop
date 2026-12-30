export const MIN_PLAYABLE_SPAN_MS = 5000;
export const MAX_TRIM_MS = 36000000;

export interface PlaybackBounds {
  startMs?: number;
  endMs?: number;
  outroMs?: number;
  introSeconds?: number;
  endSeconds?: number;
}

export interface ResolvedPlaybackBounds extends PlaybackBounds {
  startMs: number;
  endMs?: number;
}

function positiveTrimMs(ms?: number, seconds?: number): number | undefined {
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) return Math.min(MAX_TRIM_MS, Math.round(ms));
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) return Math.min(MAX_TRIM_MS, Math.round(seconds * 1000));
  return undefined;
}

function boundsFromTrimMs(introMs: number, outroMs: number, durationMs: number): ResolvedPlaybackBounds | undefined {
  const rawIntro = Number.isFinite(introMs) && introMs > 0 ? Math.min(MAX_TRIM_MS, Math.round(introMs)) : 0;
  const rawOutro = Number.isFinite(outroMs) && outroMs > 0 ? Math.min(MAX_TRIM_MS, Math.round(outroMs)) : 0;
  if (rawIntro === 0 && rawOutro === 0) return undefined;
  if (!Number.isFinite(durationMs) || durationMs <= 0) return { startMs: rawIntro };
  const maxTotalSkip = Math.max(0, Math.round(durationMs) - MIN_PLAYABLE_SPAN_MS);
  if (maxTotalSkip <= 0) return undefined;
  const startMs = Math.min(rawIntro, maxTotalSkip);
  const clampedOutro = Math.min(rawOutro, Math.max(0, maxTotalSkip - startMs));
  const endMs = clampedOutro > 0 ? Math.round(durationMs) - clampedOutro : undefined;
  if (startMs === 0 && endMs === undefined) return undefined;
  return endMs !== undefined ? { startMs, endMs } : { startMs };
}

/** Normalize trim bounds against durationMs, matching playback_core::bounds (D-09). */
export function resolvePlaybackBounds(bounds: PlaybackBounds | undefined, durationMs: number): ResolvedPlaybackBounds | undefined {
  if (!bounds) return undefined;
  const rawStart = positiveTrimMs(bounds.startMs, bounds.introSeconds) ?? 0;
  const rawEnd = positiveTrimMs(bounds.endMs, bounds.endSeconds);
  const rawOutro = positiveTrimMs(bounds.outroMs);
  if (rawStart === 0 && rawEnd === undefined && rawOutro === undefined) return undefined;

  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    if (rawEnd !== undefined && rawStart >= rawEnd) return undefined;
    return rawEnd !== undefined ? { startMs: rawStart, endMs: rawEnd } : { startMs: rawStart };
  }
  const total = Math.round(durationMs);
  if (total <= MIN_PLAYABLE_SPAN_MS) return undefined;
  if (rawEnd === undefined && rawOutro !== undefined) return boundsFromTrimMs(rawStart, rawOutro, total);
  if (rawEnd !== undefined) {
    const clampedEnd = Math.min(rawEnd, total);
    if (rawStart >= clampedEnd) return undefined;
    if (clampedEnd - rawStart < MIN_PLAYABLE_SPAN_MS) {
      return boundsFromTrimMs(rawStart, Math.max(0, total - clampedEnd), total);
    }
    const effectiveEnd = clampedEnd < total ? clampedEnd : undefined;
    if (rawStart === 0 && effectiveEnd === undefined) return undefined;
    return effectiveEnd !== undefined ? { startMs: rawStart, endMs: effectiveEnd } : { startMs: rawStart };
  }
  return boundsFromTrimMs(rawStart, 0, total);
}

export function shouldAdvanceAtEffectiveEnd(positionMs: number, durationMs: number, bounds?: PlaybackBounds): boolean {
  if (!Number.isFinite(positionMs) || positionMs < 0) return false;
  const resolved = resolvePlaybackBounds(bounds, durationMs);
  return resolved?.endMs !== undefined && positionMs >= resolved.endMs;
}

export interface AutomaticResumePolicy {
  enabled: boolean;
  thresholdSeconds: number;
  collection: boolean;
  durationSeconds: number;
  introSeconds?: number;
  endSeconds?: number;
}

export function playbackStartPosition(position: number, duration: number, policy?: AutomaticResumePolicy): number {
  if (!Number.isFinite(position) || position < 0) return 0;
  if (!policy) return position;
  const total = Number.isFinite(duration) && duration > 0 ? duration : policy.durationSeconds;
  if (position >= 1 && policy.enabled && policy.thresholdSeconds > 0 && !(Number.isFinite(total) && total > 0)) throw new Error('无法读取视频总时长，请重新播放');
  const resume = policy.enabled && (policy.thresholdSeconds <= 0 || Number.isFinite(total) && total >= policy.thresholdSeconds);
  const end = typeof policy.endSeconds === 'number' && Number.isFinite(policy.endSeconds) && policy.endSeconds > 0
    ? (Number.isFinite(total) && total > 0 ? Math.min(total, policy.endSeconds) : policy.endSeconds)
    : total;
  const start = resume && position >= 1 && (!Number.isFinite(end) || end <= 0 || position < end - 1) ? position : 0;
  const intro = policy.introSeconds ?? 0;
  return intro > 0 && (!Number.isFinite(end) || end <= 0 || intro < end - 1) ? Math.max(start, intro) : start;
}
