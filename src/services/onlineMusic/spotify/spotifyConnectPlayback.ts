import { OnlineProviderError } from '../../../types/onlineMusic';
import type { OnlineExternalPlaybackProvider, ProviderExternalPlaybackStatus } from '../../../types/onlineMusic';
import { requestSpotifyAndroidPlayer } from './spotifyInPageRuntime';
import { requireSpotifySong, spotifyUri } from './spotifyNormalize';

// Steers the active Spotify Connect device using the public Player endpoints and follows its clock.

interface ConnectState {
    item?: { uri?: string; duration_ms?: number };
    device?: { id?: string | null; supports_volume?: boolean; is_restricted?: boolean };
    progress_ms?: number;
    is_playing?: boolean;
}

interface PlayerSample {
    readAt: number;
    newState: ConnectState | null;
    previous: PlayerSample['newState'];
}

const READ_INTERVAL_MS = 2000;
const START_WINDOW_MS = 8000;
let sample: PlayerSample | null = null;
let starting: { uri: string; until: number; positionMs: number } | null = null;
let nextReadAt = 0;
let revision = 0;
let rateLimit: OnlineProviderError | null = null;
let controlledDevice: ConnectState['device'] | null = null;
let commandQueue: Promise<void> = Promise.resolve();
let desiredVolume: number | null = null;

export const resetSpotifyConnectPlayback = (): void => {
    revision += 1;
    sample = null;
    starting = null;
    nextReadAt = 0;
    rateLimit = null;
    controlledDevice = null;
    desiredVolume = null;
};

const readStatus = async (): Promise<PlayerSample> => {
    const now = Date.now();
    if (now < nextReadAt) {
        if (rateLimit) throw rateLimit;
        if (sample) return sample;
    }
    const currentRevision = revision;
    let newState: ConnectState | null;
    try {
        newState = await requestSpotifyAndroidPlayer<ConnectState>('');
    } catch (error) {
        if (!(error instanceof OnlineProviderError) || error.httpStatus !== 429) throw error;
        if (revision === currentRevision) {
            rateLimit = error;
            nextReadAt = Date.now() + Math.max(READ_INTERVAL_MS, error.retryAfterMs ?? 0);
        }
        throw error;
    }
    const answer = { readAt: Date.now(), newState, previous: sample?.newState ?? null };
    if (revision === currentRevision) {
        sample = answer;
        rateLimit = null;
        nextReadAt = answer.readAt + READ_INTERVAL_MS;
    }
    return answer;
};

const writePlayer = async (path: string, body?: object): Promise<void> => {
    const currentRevision = revision;
    if (!controlledDevice) throw new OnlineProviderError('not-playable', 'Start Spotify on a device and select it as the active player', 'spotify', 'connect-no-device');
    const deviceId = controlledDevice.id;
    const target = deviceId ? `${path}${path.includes('?') ? '&' : '?'}device_id=${encodeURIComponent(deviceId)}` : path;
    try {
        await requestSpotifyAndroidPlayer(target, 'PUT', body);
        if (revision === currentRevision) nextReadAt = 0;
    } catch (error) {
        if (error instanceof OnlineProviderError && error.httpStatus === 404) {
            throw new OnlineProviderError('not-playable', 'Start Spotify on a device and select it as the active player', 'spotify', 'connect-no-device');
        }
        if (error instanceof OnlineProviderError && error.httpStatus === 403) {
            throw new OnlineProviderError('not-playable', 'Spotify Connect requires Premium and a device that accepts remote control', 'spotify', 'connect-forbidden');
        }
        throw error;
    }
};

const enqueueCommand = (execute: () => Promise<void>): Promise<void> => {
    const currentRevision = revision;
    const command = commandQueue.catch(() => undefined).then(async () => {
        if (currentRevision === revision) await execute();
    });
    commandQueue = command;
    return command;
};

const positionOf = (seconds: number): number => Math.max(0, Math.round(seconds * 1000));
const volumePath = (percent: number): string => `/volume?volume_percent=${percent}`;

const statusForTrack = (uri: string, reading: PlayerSample): ProviderExternalPlaybackStatus => {
    const { newState: state, previous, readAt } = reading;
    const now = Date.now();
    if (starting?.uri === uri && (state?.item?.uri !== uri || state.is_playing !== true)) {
        if (now >= starting.until) {
            throw new OnlineProviderError('not-playable', 'Spotify did not confirm the requested track', 'spotify', 'connect-start-unconfirmed');
        }
        return { mediaId: uri, positionMs: starting.positionMs, durationMs: 0, isPlaying: false, ended: false, starting: true };
    }
    if (starting?.uri === uri) starting = null;

    const active = state?.device;
    if (active && active.id !== controlledDevice?.id) {
        if (state.item?.uri !== uri || active.is_restricted) {
            controlledDevice = null;
            return { mediaId: '', positionMs: 0, durationMs: 0, isPlaying: false, ended: false };
        }
        // Follow the same track when the listener transfers it in Spotify.
        controlledDevice = active;
    }

    const durationMs = state?.item?.duration_ms ?? 0;
    const isPlaying = state?.is_playing === true;
    const positionMs = (state?.progress_ms ?? 0) + (isPlaying ? Math.max(0, now - readAt) : 0);
    const earlierDuration = previous?.item?.duration_ms ?? 0;
    const reachedEnd = previous?.item?.uri === uri && previous.is_playing === true && earlierDuration > 0
        && (previous.progress_ms ?? 0) >= earlierDuration - READ_INTERVAL_MS - 500;
    if (reachedEnd && (state?.item?.uri !== uri || (!isPlaying && positionMs < 1000))) {
        return { mediaId: uri, positionMs: earlierDuration, durationMs: earlierDuration, isPlaying: false, ended: true };
    }
    if (state?.item?.uri && state.item.uri !== uri) {
        // The official app may play music selected outside Folia. Leave that playback alone.
        controlledDevice = null;
        return { mediaId: '', positionMs: 0, durationMs: 0, isPlaying: false, ended: false };
    }
    return { mediaId: state?.item?.uri ?? '', positionMs: durationMs > 0 ? Math.min(positionMs, durationMs) : positionMs, durationMs, isPlaying, ended: false };
};

export const spotifyConnectPlayback: OnlineExternalPlaybackProvider = {
    async play(song, startSec) {
        const uri = spotifyUri('track', requireSpotifySong(song));
        const positionMs = positionOf(startSec);
        const volumeBeforeStart = desiredVolume;
        resetSpotifyConnectPlayback();
        desiredVolume = volumeBeforeStart;
        const currentRevision = revision;
        await enqueueCommand(async () => {
            const active = (await readStatus()).newState?.device;
            if (revision !== currentRevision) return;
            if (active?.is_restricted) throw new OnlineProviderError('not-playable', 'The active device does not support Spotify Connect control', 'spotify', 'connect-forbidden');
            controlledDevice = active ?? null;
            const requestedVolume = desiredVolume;
            if (active && requestedVolume === 0 && active.supports_volume === false) {
                throw new OnlineProviderError('not-playable', 'Spotify cannot mute the active device', 'spotify', 'connect-forbidden');
            }
            if (active && requestedVolume !== null && active.supports_volume !== false) {
                try {
                    await writePlayer(volumePath(requestedVolume));
                } catch (error) {
                    if (requestedVolume === 0) throw error;
                    console.warn('[Spotify] Could not set Connect volume before playback', error);
                }
            }
            if (revision !== currentRevision) return;
            await writePlayer('/play', { uris: [uri], position_ms: positionMs });
            if (revision === currentRevision) starting = { uri, positionMs, until: Date.now() + START_WINDOW_MS };
        });
    },
    pause: () => enqueueCommand(async () => {
        if (!controlledDevice) return;
        await writePlayer('/pause');
        starting = null;
    }),
    resume: () => enqueueCommand(() => writePlayer('/play')),
    seek: seconds => enqueueCommand(() => writePlayer(`/seek?position_ms=${positionOf(seconds)}`)),
    setVolume(volume) {
        const percent = Math.round(Math.min(1, Math.max(0, volume)) * 100);
        desiredVolume = percent;
        return enqueueCommand(async () => {
            if (controlledDevice && controlledDevice.supports_volume !== false) await writePlayer(volumePath(percent));
        });
    },
    setRepeatOne: enabled => enqueueCommand(async () => {
        if (controlledDevice) await writePlayer(`/repeat?state=${enabled ? 'track' : 'off'}`);
    }),
    async getStatus(song) {
        const uri = spotifyUri('track', requireSpotifySong(song));
        const currentRevision = revision;
        const reading = await readStatus();
        if (currentRevision !== revision) throw new OnlineProviderError('unavailable', 'Spotify playback changed', 'spotify');
        return statusForTrack(uri, reading);
    },
    isStatusForSong: (song, status) => status.mediaId === spotifyUri('track', requireSpotifySong(song)),
};
