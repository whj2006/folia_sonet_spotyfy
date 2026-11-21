import { Capacitor, registerPlugin } from '@capacitor/core';
import { isCapacitorAndroid } from '../../../platform/runtime';

// src/services/onlineMusic/spotify/spotifyNative.ts
//
// Spotify 在安卓上的 OAuth 与授权存储（FoliaSpotify）。
//
// 由原生桥完成：
//
//  · **收 OAuth 回调** —— 桌面端是在 Node 里起 `http://127.0.0.1:5588` 等 Spotify 把浏览器
//    送回来（见 electron/spotify/signIn.cjs）。安卓 WebView 起不了服务器，所以由 Java 起。
//    用户在自己的 Spotify 应用登记 `http://127.0.0.1:5588/login`。
//  · **换 token** —— `accounts.spotify.com/api/token` 从 WebView 里调会撞 CORS。
//  · **存 refresh token** —— 用 Android Keystore 加密，重开应用后可以续期。
//
// 拿到 access token 之后，取数据（搜索 / 歌单 / 专辑）走公开 Web API，在主 WebView 里
// 直接 fetch，不再经过原生 —— 所以这里**没有任何取数代码**（见 spotifyInPageRuntime）。
//
// 为什么放在 spotify 目录里而不是与别的原生插件挤在一起（src/platform/foliaNative.ts）：
// 它是这一家的规则，就该跟着这一家 —— 那一处每多提一次平台名，架构守卫就要记一笔。

export type SpotifyNativeSession = {
    accessToken: string;
    refreshToken: string;
    /** 从拿到那一刻起算的有效期。 */
    expiresInMs: number;
};

export type SpotifySignInResult =
    | { ok: true; session: SpotifyNativeSession }
    | { ok: false; error: { code: string; message: string } };

export type SpotifyStoredSession = { clientId: string; refreshToken: string };

interface FoliaSpotifyPlugin {
    /** 开浏览器去 Spotify 同意页，回调落到本进程的 5588，换完 token 返回。 */
    signIn(options: { clientId: string }): Promise<SpotifySignInResult>;
    cancelSignIn(): Promise<void>;
    /** 用 refresh token 换一对新的。 */
    refresh(options: { clientId: string; refreshToken: string }): Promise<SpotifySignInResult>;
    loadSession(): Promise<{ session: SpotifyStoredSession | null }>;
    saveSession(options: SpotifyStoredSession): Promise<void>;
    clearSession(): Promise<void>;
    status(): Promise<{ ready: boolean; reason?: string }>;
}

const FoliaSpotify = registerPlugin<FoliaSpotifyPlugin>('FoliaSpotify');

export const loadSpotifyNativeSession = async (): Promise<SpotifyStoredSession | null> => (
    isSpotifyNativeAvailable() ? (await FoliaSpotify.loadSession()).session : null
);
export const saveSpotifyNativeSession = (session: SpotifyStoredSession): Promise<void> => (
    FoliaSpotify.saveSession({ clientId: session.clientId, refreshToken: session.refreshToken })
);
export const clearSpotifyNativeSession = (): Promise<void> => (
    isSpotifyNativeAvailable() ? FoliaSpotify.clearSession() : Promise.resolve()
);

/**
 * 安卓上 Spotify 的登录插件在不在。
 *
 * ⚠️ 不能写成 `typeof FoliaSpotify?.signIn === 'function'`：`registerPlugin` 给回来的是个
 * **代理**，任何方法名问过去都是 function，原生侧一行没写时这一句也返回 true —— 表现为
 * 「还没登录却显示有账号、点退出登录报未知错误」（真出过一次）。
 * `isPluginAvailable` 查的是原生上报的 pluginHeaders，那才是真的。
 */
export const isSpotifyNativeAvailable = (): boolean => (
    isCapacitorAndroid() && Capacitor.isPluginAvailable('FoliaSpotify')
);

/** 走完一次 OAuth（授权码 + PKCE，没有 client secret）。取消 / 超时都是 ok:false。 */
export const requestSpotifyNativeSignIn = async (clientId: string, signal?: AbortSignal): Promise<SpotifySignInResult> => {
    if (!isSpotifyNativeAvailable()) {
        return { ok: false, error: { code: 'unavailable', message: 'Spotify sign-in is not available here' } };
    }
    const cancel = () => { void FoliaSpotify.cancelSignIn().catch(() => undefined); };
    if (signal?.aborted) return { ok: false, error: { code: 'cancelled', message: 'Spotify sign-in was cancelled' } };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
        const result = await FoliaSpotify.signIn({ clientId });
        if (result && typeof result === 'object' && 'ok' in result) return result;
        return { ok: false, error: { code: 'invalid-response', message: 'Spotify sign-in returned a malformed result' } };
    } catch (error) {
        return { ok: false, error: { code: 'unavailable', message: error instanceof Error ? error.message : String(error) } };
    } finally {
        signal?.removeEventListener('abort', cancel);
    }
};

/** 用 refresh token 换一对新的 token。 */
export const refreshSpotifyNativeSession = async (clientId: string, refreshToken: string): Promise<SpotifySignInResult> => {
    if (!isSpotifyNativeAvailable()) {
        return { ok: false, error: { code: 'unavailable', message: 'Spotify sign-in is not available here' } };
    }
    try {
        const result = await FoliaSpotify.refresh({ clientId, refreshToken });
        if (result && typeof result === 'object' && 'ok' in result) return result;
        return { ok: false, error: { code: 'invalid-response', message: 'Spotify refresh returned a malformed result' } };
    } catch (error) {
        return { ok: false, error: { code: 'unavailable', message: error instanceof Error ? error.message : String(error) } };
    }
};
