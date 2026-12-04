import type { LocalPlaylist, SongResult } from '../types';
import { getPlaybackSongKey, getPlaybackSourceRef } from '../utils/appPlaybackGuards';
import { withoutCredentials } from './onlineMusic/rawResponse';

// Folia playlists store local references and public online snapshots under stable playback keys.
export const onlinePlaylistSnapshot = (song: SongResult): SongResult | null => {
    const source = getPlaybackSourceRef(song);
    if (source.kind !== 'online' || !source.providerId || !source.mediaId || !Array.isArray(song.artists) || !song.album) return null;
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
        qqMid: song.qqMid,
        kgHash: song.kgHash,
        sourceRef: {
            kind: 'online', providerId: source.providerId, mediaId: source.mediaId, variant: source.variant,
            ...(providerData && typeof providerData === 'object' && !Array.isArray(providerData) ? { providerData } : {}),
        },
    };
};

export const appendFoliaTracks = (playlist: LocalPlaylist, songs: readonly SongResult[]): LocalPlaylist => {
    const remote = new Map((playlist.remoteTracks ?? []).map(song => [getPlaybackSongKey(song), song]));
    const local = new Set(playlist.songIds);
    const order = new Set([...(playlist.trackOrder ?? []), ...playlist.songIds.map(id => `local:${id}`), ...remote.keys()]);
    for (const song of songs) {
        const source = getPlaybackSourceRef(song);
        if (source.kind === 'local') local.add(source.mediaId);
        else {
            const snapshot = onlinePlaylistSnapshot(song);
            if (!snapshot || playlist.isFavorite) throw new Error('This song cannot be saved in this Folia playlist');
            remote.set(getPlaybackSongKey(snapshot), snapshot);
        }
        order.add(getPlaybackSongKey(song));
    }
    return { ...playlist, songIds: [...local], remoteTracks: [...remote.values()], trackOrder: [...order] };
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
