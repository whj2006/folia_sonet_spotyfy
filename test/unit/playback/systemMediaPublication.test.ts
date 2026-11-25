// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type * as CapacitorModule from '@capacitor/core';
import { useCapacitorPlaybackBridge } from '@/hooks/useCapacitorPlaybackBridge';
import type * as RuntimeModule from '@/platform/runtime';
import { PlayerState, type SongResult } from '@/types';

// Verify that handing the system card to a companion stops Folia's media service updates.
const plugin = vi.hoisted(() => ({
    update: vi.fn(async () => undefined),
    setState: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    setQueueMirror: vi.fn(async () => undefined),
    setQueueMirrorIndex: vi.fn(async () => undefined),
    consumeLikeOverrides: vi.fn(async () => ({ overrides: [] })),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
}));

vi.mock('@capacitor/core', async importOriginal => ({
    ...await importOriginal<typeof CapacitorModule>(),
    registerPlugin: (name: string) => name === 'FoliaPlayback' ? plugin : {},
}));
vi.mock('@/platform/runtime', async importOriginal => ({
    ...await importOriginal<typeof RuntimeModule>(),
    isCapacitorAndroid: () => true,
}));
vi.mock('@/hooks/useNativePlaybackReconciliation', () => ({
    useNativePlaybackReconciliation: () => ({ pending: false, refresh: () => undefined }),
}));
vi.mock('@/services/playbackEngine/nativePlaybackSync', () => ({
    isNativePlaybackReconciling: () => false,
}));
vi.mock('@/services/playbackEngine/nativePlaybackEngine', () => ({
    nativePlaybackEngine: { ownsPlayback: () => false, subscribe: () => () => undefined },
}));
vi.mock('@/services/onlineMusic/omni', () => ({
    applyNativeLikeOverrides: vi.fn(),
    omni: { syncNativeGatewayCredentials: vi.fn() },
}));
vi.mock('@/services/onlineMusic/songMetadata', () => ({
    getProviderSongMetadata: (song: SongResult) => ({ ...song, coverUrl: undefined }),
    getSongArtistLabel: () => 'Test artist',
    getSongAlbumLabel: () => 'Test album',
    getSongCoverUrl: () => undefined,
}));

const song: SongResult = {
    id: 12, name: 'Folia track', durationMs: 100_000, artists: [], album: { id: 1, name: 'Test album' },
};
const queue = [song];
const playRef = { current: async () => undefined };
const actionRef = { current: () => undefined };

function Probe({ publishes }: { publishes: boolean }) {
    useCapacitorPlaybackBridge({
        currentSong: song,
        playerState: PlayerState.PLAYING,
        cachedCoverUrl: null,
        queue,
        publishesSystemMedia: publishes,
        mediaSessionPlayRef: playRef,
        mediaSessionPauseRef: actionRef,
        mediaSessionPrevRef: actionRef,
        mediaSessionNextRef: actionRef,
    });
    return null;
}

it('releases Folia’s system card while its companion plays and restores it for local playback', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const root = createRoot(document.createElement('div'));
    try {
        await act(async () => { root.render(React.createElement(Probe, { publishes: true })); });
        expect(plugin.update).toHaveBeenCalledTimes(1);
        expect(plugin.setState).toHaveBeenCalledTimes(1);
        expect(plugin.setQueueMirror).toHaveBeenCalledTimes(1);

        await act(async () => { root.render(React.createElement(Probe, { publishes: false })); });
        expect(plugin.stop).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(3000);
        expect(plugin.update).toHaveBeenCalledTimes(1);
        expect(plugin.setState).toHaveBeenCalledTimes(1);
        expect(plugin.setQueueMirror).toHaveBeenCalledTimes(1);

        await act(async () => { root.render(React.createElement(Probe, { publishes: true })); });
        expect(plugin.update).toHaveBeenCalledTimes(2);
        expect(plugin.setState).toHaveBeenCalledTimes(2);
        expect(plugin.setQueueMirror).toHaveBeenCalledTimes(2);
    } finally {
        act(() => root.unmount());
        vi.useRealTimers();
        vi.unstubAllGlobals();
    }
});
