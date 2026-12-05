import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfirmDialog } from '../../components/shared/useConfirmDialog';
import { omni } from '../../services/onlineMusic/omni';
import type { FoliaPlaylistOrigin } from '../../types/foliaPlaylist';

// An origin attached to an imported file must be confirmed before Folia contacts its provider.
export const useFoliaOriginConfirmation = (isDaylight: boolean) => {
    const { ask, dialog } = useConfirmDialog(isDaylight);
    const { t } = useTranslation();
    const confirmPlaylistOrigin = useCallback((origin: FoliaPlaylistOrigin) => ask({
        title: t('playlist.foliaRefreshOrigin'),
        description: t('playlist.foliaConfirmOrigin', {
            provider: origin.sourceId === 'navidrome' ? t('navidrome.title') : omni.getProviderLabel(origin.sourceId),
            kind: t(origin.collectionType === 'album' ? 'libraryTui.itemType.album' : 'libraryTui.itemType.playlist'),
            name: origin.name,
            id: origin.collectionId,
        }),
        confirmText: t('common.confirm'),
        cancelText: t('common.cancel'),
    }), [ask, t]);
    return { confirmPlaylistOrigin, originDialog: dialog };
};
