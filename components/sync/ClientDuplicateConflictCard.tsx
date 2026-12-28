import { useState } from 'react';
import { Alert } from 'react-native';
import { GitBranch } from 'lucide-react-native';
import { Text, XStack } from 'tamagui';
import { useBizlinkColors, BIZLINK_FONTS } from '../../lib/theme';
import { useSession } from '../../lib/session-store';
import { runSync } from '../../lib/sync-engine';
import { showToast } from '../../lib/toast';
import { discardConflictedClient, renameConflictedClient } from '../../lib/client-conflict-resolution';
import type { SyncHistoryEntry } from '../../lib/sync-history';
import { BizCard } from '../bizlink/BizCard';
import { BizButton } from '../bizlink/BizButton';
import { ConflictNoticeScreen } from './ConflictNoticeScreen';

/**
 * A client record in conflict. Clients only conflict on the company-name
 * unique index, and the resolution actions re-check that the conflicted row
 * is the INSERT, so the grouped entry's latest operation doesn't matter.
 */
export function isClientDuplicateConflict(entry: SyncHistoryEntry): boolean {
  return entry.parentTable === 'clients' && entry.status === 'conflict';
}

interface ClientDuplicateConflictCardProps {
  entry: SyncHistoryEntry;
  /** Called after a successful rename or discard so the screen can reload / leave. */
  onResolved: () => void;
}

/**
 * Sync Record screen card for a rejected duplicate client: explains what
 * happened and opens ConflictNoticeScreen with Rename / Discard wired to
 * lib/client-conflict-resolution.ts. Shared by the Sales and Manager screens.
 */
export function ClientDuplicateConflictCard({ entry, onResolved }: ClientDuplicateConflictCardProps) {
  const BIZLINK_COLORS = useBizlinkColors();
  const { profileId } = useSession();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const clientId = entry.parentId;

  async function run(action: () => Promise<void>, successMessage: string): Promise<void> {
    setBusy(true);
    try {
      await action();
      setOpen(false);
      showToast(successMessage);
      if (profileId) runSync(profileId).catch(() => {});
      onResolved();
    } catch (err) {
      Alert.alert("Couldn't resolve", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function handleRename(newName: string): void {
    void run(() => renameConflictedClient(clientId, newName), '✓ Renamed — uploading again');
  }

  function handleDiscard(): void {
    Alert.alert(
      'Discard your copy?',
      `"${entry.label}" will be removed from this phone. Use the existing client instead.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Discard', style: 'destructive', onPress: () => void run(() => discardConflictedClient(clientId), '✓ Your copy was removed') },
      ]
    );
  }

  return (
    <BizCard marginTop="$3">
      <XStack gap="$2" alignItems="center" marginBottom="$2">
        <GitBranch size={16} color={BIZLINK_COLORS.orange} strokeWidth={1.75} />
        <Text fontSize={14} fontFamily={BIZLINK_FONTS.semibold} color={BIZLINK_COLORS.text} flex={1}>
          This client already exists
        </Text>
      </XStack>
      <Text fontSize={13} fontFamily={BIZLINK_FONTS.medium} color={BIZLINK_COLORS.muted} lineHeight={19} marginBottom="$3">
        The server already has a client with this name in this city, so this one wasn&apos;t uploaded. It&apos;s only
        saved on this phone until you choose what to do.
      </Text>
      <BizButton label="Resolve" onPress={() => setOpen(true)} />
      <ConflictNoticeScreen
        visible={open}
        variant="conflict"
        recordLabel={entry.label}
        onRename={handleRename}
        onUseServerVersion={handleDiscard}
        onClose={() => setOpen(false)}
        busy={busy}
      />
    </BizCard>
  );
}
