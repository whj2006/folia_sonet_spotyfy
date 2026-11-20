import type { SongResult } from '../../../types';
import type { ProviderLyricsResult } from '../../../types/onlineMusic';
import { parseLyricsByFormat } from '../../../utils/lyrics/parserCore';
import { requestSpotifyTimedLyrics } from './spotifyTransport';

// Finds timecoded lyrics by track metadata when Spotify's public API has no lyrics endpoint.

export const getSpotifyAndroidLyrics = async (song: SongResult): Promise<ProviderLyricsResult> => {
    const empty = { lyrics: null, isPureMusic: false };
    const artist = song.artists[0]?.name.trim();
    const title = song.name.trim();
    if (!artist || !title) return empty;
    const query = new URLSearchParams({ track_name: title, artist_name: artist });
    if (song.album.name) query.set('album_name', song.album.name);
    const duration = Math.round(song.durationMs / 1000);
    if (duration > 0) query.set('duration', String(duration));
    try {
        const result = await requestSpotifyTimedLyrics(query);
        if (duration > 0 && result?.duration && Math.abs(result.duration - duration) > 3) return empty;
        const mainText = result?.syncedLyrics;
        const lyrics = typeof mainText === 'string' ? parseLyricsByFormat('lrc', mainText) : null;
        return lyrics?.lines.length ? { lyrics, mainText: mainText ?? undefined, isPureMusic: false } : empty;
    } catch (error) {
        console.warn('[Spotify] Timed lyric lookup failed', error);
        return empty;
    }
};
