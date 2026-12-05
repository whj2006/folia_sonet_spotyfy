import type { LocalPlaylist, SongResult } from '../types';
import type { NavidromeSong } from '../types/navidrome';
import { getPlaybackSongKey, getPlaybackSourceRef, resolveNavidromePlaybackCarrier } from '../utils/appPlaybackGuards';
import { withoutCredentials } from './onlineMusic/rawResponse';

// Folia playlists store local references and public online snapshots under stable playback keys.
export const onlinePlaylistSnapshot = (song: SongResult): SongResult | null => {
    const source = getPlaybackSourceRef(song);
    if (source.kind !== 'online' || !source.providerId || !source.mediaId || !Array.isArray(song.artists)) return null;
    const providerData = withoutCredentials(source.providerData, ['authorization', 'apiKey']);
    return {
        id: song.id,
        name: song.name,
        artists: song.artists,
        album: song.album,
        durationMs: song.durationMs,
        aliases: song.aliases,
        translatedNames: song.translatedNames,
        isVideo: song.isVideo,
        isPureMusic: song.isPureMusic,
        privilege: song.privilege,
        fee: song.fee,
        resourceState: song.resourceState,
        kgHash: song.kgHash,
        sourceRef: {
            kind: 'online', providerId: source.providerId, mediaId: source.mediaId, variant: source.variant,
            ...(providerData && typeof providerData === 'object' && !Array.isArray(providerData) ? { providerData } : {}),
        },
    };
};

// Save the server's track identity and display metadata. Rebuild authenticated URLs from the live config.
export const navidromePlaylistSnapshot = (song: SongResult): NavidromeSong | null => {
    const source = getPlaybackSourceRef(song);
    if (source.kind !== 'navidrome') return null;
    const data = resolveNavidromePlaybackCarrier(song)?.navidromeData;
    if (!data || !source.mediaId || data.id !== source.mediaId) return null;
    return {
        id: source.mediaId,
        name: song.name,
        artists: song.artists.map(({ id, name }) => ({ id, name })),
        album: { id: song.album.id, name: song.album.name },
        durationMs: song.durationMs,
        isNavidrome: true,
        sourceRef: source,
        navidromeData: {
            id: data.id, streamUrl: '', coverArtId: data.coverArtId, serverScope: data.serverScope,
            albumId: data.albumId, artistId: data.artistId,
            path: '', suffix: data.suffix, bitRate: data.bitRate, contentType: data.contentType,
            bitDepth: data.bitDepth, samplingRate: data.samplingRate, channelCount: data.channelCount,
        },
    };
};

const assertMatchingNavidromeAccount = (existing: SongResult | undefined, song: SongResult): void => {
    const stored = resolveNavidromePlaybackCarrier(existing)?.navidromeData.serverScope;
    if (stored && stored !== resolveNavidromePlaybackCarrier(song)?.navidromeData.serverScope) {
        throw new Error('The saved Navidrome track belongs to another account');
    }
};

export const appendFoliaTracks = (playlist: LocalPlaylist, songs: readonly SongResult[]): LocalPlaylist => {
    const remote = new Map((playlist.remoteTracks ?? []).map(song => [getPlaybackSongKey(song), song]));
    const local = new Set(playlist.songIds);
    const order = new Set([...(playlist.trackOrder ?? []), ...playlist.songIds.map(id => `local:${id}`), ...remote.keys()]);
    for (const song of songs) {
        const source = getPlaybackSourceRef(song);
        if (source.kind === 'local') local.add(source.mediaId);
        else {
            const snapshot = source.kind === 'navidrome' ? navidromePlaylistSnapshot(song) : onlinePlaylistSnapshot(song);
            if (!snapshot || playlist.isFavorite) throw new Error('This song cannot be saved in this Folia playlist');
            const key = getPlaybackSongKey(snapshot);
            assertMatchingNavidromeAccount(remote.get(key), snapshot);
            remote.set(key, snapshot);
        }
        order.add(getPlaybackSongKey(song));
    }
    return { ...playlist, songIds: [...local], remoteTracks: [...remote.values()], trackOrder: [...order] };
};

// Refill the original tracks' slots in upstream order and keep manual or removed tracks in place.
export const syncFoliaTracksWithOrigin = (playlist: LocalPlaylist, songs: readonly SongResult[]) => {
    const remote = new Map((playlist.remoteTracks ?? []).map(song => [getPlaybackSongKey(song), song]));
    const existing = new Set([
        ...playlist.songIds.map(id => `local:${id}`), ...remote.keys(),
    ]);
    const additions = songs.filter(song => {
        const key = getPlaybackSongKey(song);
        assertMatchingNavidromeAccount(remote.get(key), song);
        return !existing.has(key);
    });
    const next = appendFoliaTracks(playlist, additions);
    const latestKeys = [...new Set(songs.map(getPlaybackSongKey))];
    const latest = new Set(latestKeys);
    const oldOrigin = new Set(playlist.origin?.trackKeys);
    const moving = latestKeys.filter(key => oldOrigin.has(key) || !existing.has(key));
    let index = 0;
    const trackOrder = (next.trackOrder ?? []).filter(key => existing.has(key)).map(key => (
        oldOrigin.has(key) && latest.has(key) ? moving[index++] : key
    ));
    trackOrder.push(...moving.slice(index));
    return {
        playlist: { ...next, trackOrder },
        trackKeys: latestKeys,
        added: (next.remoteTracks?.length ?? 0) - (playlist.remoteTracks?.length ?? 0),
    };
};

export const orderFoliaTracks = (
    localTracks: SongResult[], remoteTracks: readonly SongResult[] = [], order: readonly string[] = [],
): SongResult[] => {
    if (!remoteTracks.length) return localTracks;
    const tracks = new Map([...localTracks, ...remoteTracks].map(song => [getPlaybackSongKey(song), song]));
    const ordered = [...new Set([...order, ...tracks.keys()])];
    return ordered.flatMap(key => {
        const track = tracks.get(key);
        return track ? [track] : [];
    });
};
