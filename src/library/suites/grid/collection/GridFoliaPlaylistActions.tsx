import { Download, ListPlus, Loader2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../../../components/ui/Button';
import type { CollectionMutationController, CollectionMutationSnapshot } from '../../../core/collection/mutations/mutations.contract';

// Keep Folia's transfer and file actions together in the collection information panel.
export const GridFoliaPlaylistActions = ({ mutations, snapshot }: {
    mutations: CollectionMutationController | null | undefined;
    snapshot: CollectionMutationSnapshot;
}) => {
    const { t } = useTranslation();
    const actions = [
        { capability: snapshot.capabilities.saveToFolia, label: t('playlist.foliaSaveCollection'), icon: ListPlus, run: () => mutations?.saveToFolia() },
        { capability: snapshot.capabilities.refreshFoliaOrigin, label: t('playlist.foliaRefreshOrigin'), icon: RefreshCw, run: () => mutations?.refreshFoliaOrigin() },
        { capability: snapshot.capabilities.exportPlaylist, label: t('localMusic.exportPlaylist'), icon: Download, run: () => mutations?.exportPlaylist() },
    ];
    return actions.filter(({ capability }) => capability.supported).map(({ capability, label, icon, run }) => (
        <Button
            key={label}
            onClick={() => void run()}
            disabled={!capability.enabled}
            icon={capability.pending ? undefined : icon}
            className="w-full py-2.5 rounded-full text-xs font-semibold bg-zinc-800/10 dark:bg-zinc-100/10 hover:bg-zinc-900 hover:text-zinc-100 dark:hover:bg-zinc-100 dark:hover:text-zinc-900 transition-all flex items-center justify-center gap-1.5 disabled:opacity-40 cursor-pointer"
        >
            {capability.pending && <Loader2 size={14} className="animate-spin" />}
            {label}
        </Button>
    ));
};
