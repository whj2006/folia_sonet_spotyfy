import type { SongResult, StageLoopMode } from '../../types';
import { getPlaybackSongKey } from '../../utils/appPlaybackGuards';
import { nextQueueIndex, queueIndexOf } from '../../utils/playbackNeighbors';

// Select only contiguous, distinct successors belonging to the current external provider.
export function externalQueueSuccessors(song: SongResult, queue: SongResult[], mode: StageLoopMode, isFm: boolean, isPlayable: (song: SongResult) => boolean = () => true): SongResult[] {
    if (mode === 'one' || isFm || song.sourceRef?.kind !== 'online') return [];
    let index = queueIndexOf(queue, song);
    if (index < 0) return [];
    const seen = new Set([getPlaybackSongKey(song)]);
    const result: SongResult[] = [];
    for (let count = 0; count < queue.length && result.length < 2; count++) {
        // At the end of a shuffle Folia chooses a new order; the old first song is not its next.
        if (mode === 'shuffle' && index === queue.length - 1) break;
        index = nextQueueIndex(queue.length, index, mode);
        const next = queue[index];
        if (!next || next.sourceRef?.kind !== 'online' || next.sourceRef.providerId !== song.sourceRef.providerId
            || seen.has(getPlaybackSongKey(next))) break;
        if (!isPlayable(next)) continue;
        result.push(next);
        seen.add(getPlaybackSongKey(next));
    }
    return result;
}

// A queue edit can invalidate any skipped successor, even when the last one is unchanged.
export function matchExternalQueueContinuation(
    expected: SongResult[],
    mediaIds: readonly string[],
    matches: (song: SongResult, mediaId: string) => boolean,
): SongResult | undefined {
    if (mediaIds.every((id, index) => expected[index] && matches(expected[index], id))) {
        return expected[mediaIds.length - 1];
    }
}
