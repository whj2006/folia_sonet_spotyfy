import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OnlineProviderError } from '@/types/onlineMusic';
import { getSpotifyAndroidLyrics } from '@/services/onlineMusic/spotify/spotifyAndroidLyrics';
import { resetSpotifyConnectPlayback, spotifyConnectPlayback } from '@/services/onlineMusic/spotify/spotifyConnectPlayback';
import { runSpotifyInPage } from '@/services/onlineMusic/spotify/spotifyInPageRuntime';
import { normalizeSpotifySong } from '@/services/onlineMusic/spotify/spotifyNormalize';

// Exercises the Android provider against the public catalog, player and lyrics response shapes.

const { http, signIn, refresh } = vi.hoisted(() => ({
    http: vi.fn<(url: string, options?: RequestInit) => Promise<Response>>(),
    signIn: vi.fn(),
    refresh: vi.fn(),
}));

vi.mock('@/services/nativeHttpFetch', () => ({ createNativeFetch: () => http }));
vi.mock('@/services/onlineMusic/spotify/spotifyNative', () => ({
    isSpotifyNativeAvailable: () => true,
    requestSpotifyNativeSignIn: signIn,
    refreshSpotifyNativeSession: refresh,
}));

const clientId = 'a'.repeat(32);
const mediaId = 's'.repeat(22);
const uri = `spotify:track:${mediaId}`;
const song = normalizeSpotifySong({
    __typename: 'Track', uri, name: 'A track',
    artists: { items: [{ uri: `spotify:artist:${'t'.repeat(22)}`, profile: { name: 'An artist' } }] },
    duration: { totalMilliseconds: 181000 },
});

const signInWith = async (expiresInMs = 3_600_000) => {
    signIn.mockResolvedValueOnce({ ok: true, session: { accessToken: 'test-access', refreshToken: 'test-refresh', expiresInMs } });
    await runSpotifyInPage('login_start', { clientId });
};

const playerStatus = (progress: number, playing = true, deviceId: string | null = 'phone', mediaUri = uri) => Response.json({
    device: { id: deviceId, supports_volume: true }, item: { uri: mediaUri, duration_ms: 181000 },
    progress_ms: progress, is_playing: playing,
});

describe('Spotify on Android', () => {
    beforeEach(() => {
        http.mockReset();
        signIn.mockReset();
        refresh.mockReset();
        resetSpotifyConnectPlayback();
        vi.useFakeTimers();
        vi.setSystemTime(0);
    });

    afterEach(async () => {
        await runSpotifyInPage('logout');
        vi.useRealTimers();
    });

    it('uses the supplied app and public search limit', async () => {
        await expect(runSpotifyInPage('login_start', { clientId: 'bad' })).rejects.toMatchObject({ code: 'invalid-response' });
        await signInWith();
        expect(signIn).toHaveBeenCalledExactlyOnceWith(clientId, undefined);
        http.mockResolvedValueOnce(Response.json({ tracks: { items: [] } }));
        await runSpotifyInPage('query', { name: 'searchTracks', variables: { limit: 50, offset: 10, searchTerm: 'A track' } });
        expect(http).toHaveBeenCalledWith('https://api.spotify.com/v1/search?q=A%20track&type=track&limit=10&offset=10', expect.any(Object));
    });

    it('discards a sign-in result if the account form was closed while authorizing', async () => {
        const request = new AbortController();
        signIn.mockImplementationOnce(async () => {
            request.abort();
            return { ok: true, session: { accessToken: 'late', refreshToken: 'late-test', expiresInMs: 3600000 } };
        });
        await expect(runSpotifyInPage('login_start', { clientId, signal: request.signal })).rejects.toMatchObject({ code: 'auth-required' });
        expect(await runSpotifyInPage('login_status')).toBeNull();
    });

    it('preserves the order and unknown values of saved-track lookups over the 40-URI limit', async () => {
        await signInWith();
        const uris = Array.from({ length: 42 }, (_, index) => `spotify:track:${String(index).padStart(22, 'a')}`);
        http.mockResolvedValueOnce(Response.json(Array.from({ length: 40 }, () => true)))
            .mockResolvedValueOnce(Response.json([false]));
        const answer = await runSpotifyInPage('query', { name: 'areEntitiesInLibrary', variables: { uris } });
        expect(answer).toMatchObject({ lookup: [...uris.slice(0, 40).map(() => ({ data: { saved: true } })), { data: { saved: false } }, { data: { saved: undefined } }] });
        expect(http).toHaveBeenCalledTimes(2);
    });

    it('refreshes once for concurrent calls and keeps the app ID paired with the token', async () => {
        await signInWith(1000);
        refresh.mockResolvedValueOnce({ ok: true, session: { accessToken: 'renewed', refreshToken: 'renewed-test', expiresInMs: 3600000 } });
        http.mockImplementation(async () => Response.json({ items: [] }));
        await Promise.all([runSpotifyInPage('library'), runSpotifyInPage('library')]);
        expect(refresh).toHaveBeenCalledExactlyOnceWith(clientId, 'test-refresh');
        expect(http).toHaveBeenCalledTimes(2);
    });

    it('starts the full track on the active device and follows its clock', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(3000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(15000));
        await spotifyConnectPlayback.play(song, 15);
        expect(http).toHaveBeenNthCalledWith(2, 'https://api.spotify.com/v1/me/player/play?device_id=phone', expect.objectContaining({
            method: 'PUT', body: JSON.stringify({ uris: [uri], position_ms: 15000 }),
        }));
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: uri, isPlaying: true, positionMs: 15000 });
        vi.setSystemTime(700);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ positionMs: 15700 });
        expect(http).toHaveBeenCalledTimes(3);
    });

    it('reports a missing playback device without writing a playback command', async () => {
        await signInWith();
        http.mockResolvedValueOnce(new Response(null, { status: 204 }));
        const error: unknown = await spotifyConnectPlayback.play(song, 0).catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(OnlineProviderError);
        expect(error).toMatchObject({ cause: 'connect-no-device' });
        expect(http).toHaveBeenCalledTimes(1);
    });

    it('applies a requested mute before starting the external track', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(3000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const volume = spotifyConnectPlayback.setVolume?.(0);
        await spotifyConnectPlayback.play(song, 0);
        await volume;
        expect(http.mock.calls.map(([url]) => url)).toEqual([
            'https://api.spotify.com/v1/me/player',
            'https://api.spotify.com/v1/me/player/volume?volume_percent=0&device_id=phone',
            'https://api.spotify.com/v1/me/player/play?device_id=phone',
        ]);
    });

    it('does not pause another track selected in the official app', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(2000))
            .mockResolvedValueOnce(playerStatus(1000, true, 'phone', `spotify:track:${'p'.repeat(22)}`));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(2500);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ mediaId: '', isPlaying: false });
        await spotifyConnectPlayback.pause();
        expect(http).toHaveBeenCalledTimes(4);
    });

    it('queues pause behind a start waiting for the device, including devices without an ID', async () => {
        await signInWith();
        let answer!: (response: Response) => void;
        http.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const play = spotifyConnectPlayback.play(song, 0);
        await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(1));
        const pause = spotifyConnectPlayback.pause();
        answer(playerStatus(3000, true, null));
        await Promise.all([play, pause]);
        expect(http.mock.calls.map(([url]) => url)).toEqual([
            'https://api.spotify.com/v1/me/player', 'https://api.spotify.com/v1/me/player/play', 'https://api.spotify.com/v1/me/player/pause',
        ]);
    });

    it('retargets commands when the same track moves to a different device', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(3000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(6000, true, 'speaker'))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        await spotifyConnectPlayback.seek(20);
        expect(http).toHaveBeenLastCalledWith('https://api.spotify.com/v1/me/player/seek?position_ms=20000&device_id=speaker', expect.any(Object));
    });

    it('ignores an older status response after starting another track on a new device', async () => {
        await signInWith();
        let answer!: (response: Response) => void;
        http.mockResolvedValueOnce(playerStatus(1000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(2000))
            .mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
            .mockResolvedValueOnce(playerStatus(5000, true, 'speaker'))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(3000);
        const stale = expect(spotifyConnectPlayback.getStatus(song)).rejects.toMatchObject({ code: 'unavailable' });
        await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(4));
        const otherId = 'p'.repeat(22);
        await spotifyConnectPlayback.play({ ...song, id: otherId, sourceRef: { kind: 'online', providerId: 'spotify', mediaId: otherId } }, 0);
        answer(playerStatus(4000));
        await stale;
        await spotifyConnectPlayback.seek(20);
        expect(http).toHaveBeenLastCalledWith('https://api.spotify.com/v1/me/player/seek?position_ms=20000&device_id=speaker', expect.any(Object));
    });

    it('does not advance the last playback sample when Spotify has asked it to wait', async () => {
        await signInWith();
        http.mockResolvedValueOnce(playerStatus(2000))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(playerStatus(4000))
            .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '30' } }));
        await spotifyConnectPlayback.play(song, 0);
        await spotifyConnectPlayback.getStatus(song);
        vi.setSystemTime(3000);
        await expect(spotifyConnectPlayback.getStatus(song)).rejects.toMatchObject({ httpStatus: 429 });
        vi.setSystemTime(8000);
        await expect(spotifyConnectPlayback.getStatus(song)).rejects.toMatchObject({ httpStatus: 429 });
        expect(http).toHaveBeenCalledTimes(4);
    });

    it('reports when the active player never confirms a start', async () => {
        await signInWith();
        const other = () => playerStatus(2000, true, 'phone', `spotify:track:${'p'.repeat(22)}`);
        http.mockResolvedValueOnce(other())
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(other())
            .mockResolvedValueOnce(other());
        await spotifyConnectPlayback.play(song, 0);
        expect(await spotifyConnectPlayback.getStatus(song)).toMatchObject({ starting: true });
        vi.setSystemTime(8100);
        await expect(spotifyConnectPlayback.getStatus(song)).rejects.toMatchObject({ cause: 'connect-start-unconfirmed' });
    });

    it('fetches timecoded lyrics without including account credentials', async () => {
        http.mockResolvedValueOnce(Response.json({ syncedLyrics: '[00:01.00]First line\n[00:02.00]Second line', duration: 181 }));
        const result = await getSpotifyAndroidLyrics(song);
        expect(result.lyrics?.lines).toHaveLength(2);
        expect(http).toHaveBeenCalledExactlyOnceWith('https://lrclib.net/api/get?track_name=A+track&artist_name=An+artist&duration=181', {
            headers: { Accept: 'application/json' },
        });
    });
});
