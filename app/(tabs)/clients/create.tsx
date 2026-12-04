import { useEffect, useState, type ReactNode } from 'react';
import { Alert, Pressable, ScrollView } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { ClipboardList, Info, Lightbulb } from 'lucide-react-native';
import { Spinner, Text, XStack, YStack } from 'tamagui';
import { useSession } from '../../../lib/session-store';
import {
  checkCompanyNameDuplicate,
  checkLocalDuplicate,
  checkSimilarCompanyWarnings,
  createClient,
  DuplicateCheckUnavailableError,
  DuplicateCompanyNameError,
  getCompanyDirectoryRefreshedAt,
} from '../../../lib/client-service';
import { formatDirectoryAge, isCompanyDirectoryFresh } from '../../../lib/company-directory-freshness';
import { AccountSuspendedError } from '../../../lib/app-lock/account-status';
import { useBizlinkColors, BIZLINK_FONTS, BIZLINK_ON_INK } from '../../../lib/theme';
import { showToast } from '../../../lib/toast';
import { BizTopBar } from '../../../components/bizlink/BizTopBar';
import { BizField } from '../../../components/bizlink/BizField';
import { BizCard } from '../../../components/bizlink/BizCard';
import { BizButton } from '../../../components/bizlink/BizButton';
import { KeyboardAwareScrollView } from '../../../components/ui/KeyboardAwareScrollView';
import { CityMunicipalitySelector } from '../../../components/bizlink/CityMunicipalitySelector';
import { COMPANY_NAME_MAX_LENGTH } from '../../../lib/field-validation';
import { useClientFlowRoutes } from '../../../lib/use-role-routes';
import type { PsgcLocality } from '../../../lib/data/psgc-localities';

// When the live server check comes back 'unknown' (offline / timeout) the
// result depends on how fresh this phone's offline client list is:
//   'unverified'   — list refreshed within 24h: allowed, with a warning.
//   'unverifiable' — list stale or never pulled: blocked until the server can
//                    be reached. Allowing this is how duplicates used to slip
//                    through and then get rejected at sync.
// createClient() enforces the same rule at write time.
type DupState = 'idle' | 'checking' | 'duplicate' | 'available' | 'unverified' | 'unverifiable';

/**
 * Two-phase client creation (F-001, Wireframe a-createclient): company name
 * only. The rest of the info has a 1-month completion window (Complete Info),
 * or gets captured in the first meeting.
 *
 * T-002/T-003: writes to local SQLite + outbox first (offline-first,
 * ADR-001/002/004) — never a direct Supabase insert. The sync engine (T-002)
 * pushes the outbox row when connectivity allows.
 */
export default function CreateClientScreen() {
  const insets = useSafeAreaInsets();
  const BIZLINK_COLORS = useBizlinkColors();
  const { profileId, markSuspended } = useSession();
  const routes = useClientFlowRoutes();
  const [companyName, setCompanyName] = useState('');
  const [selectedLocality, setSelectedLocality] = useState<PsgcLocality | null>(null);
  const [dupState, setDupState] = useState<DupState>('idle');
  const [directoryRefreshedAt, setDirectoryRefreshedAt] = useState<string | null>(null);
  const [recheckNonce, setRecheckNonce] = useState(0);
  const [similarNames, setSimilarNames] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  // Debounced duplicate check (T-005, sped up B-020): the button gates on a
  // LOCAL-only check (SQLite rows + snapshot cache) — sub-millisecond, so it
  // no longer waits on a live Supabase round-trip (up to 8s) before
  // activating. The full check (local + live) still runs in the background
  // right after, purely to surface an early "may duplicate na sa server"
  // hint — it can arrive late without blocking anything, since createClient()
  // re-runs the full check as the actual write-time safety gate anyway.
  useEffect(() => {
    const name = companyName.trim();
    const cityValue = selectedLocality?.name.trim() ?? '';
    if (!name || !cityValue) {
      setDupState('idle');
      return;
    }
    setDupState('checking');
    let cancelled = false;
    const timer = setTimeout(async () => {
      const local = await checkLocalDuplicate(name, cityValue);
      if (cancelled) return;
      if (local === 'duplicate') {
        setDupState('duplicate');
        return;
      }
      setDupState('available');
      // Background-only from here: downgrades to 'duplicate' if the server
      // knows the name, or to 'unverified'/'unverifiable' if it couldn't be
      // reached (see DupState above).
      checkCompanyNameDuplicate(name, cityValue)
        .then(async (result) => {
          if (cancelled) return;
          if (result === 'duplicate') {
            setDupState('duplicate');
            return;
          }
          if (result !== 'unknown') return;
          const refreshedAt = await getCompanyDirectoryRefreshedAt();
          if (cancelled) return;
          setDirectoryRefreshedAt(refreshedAt);
          setDupState(isCompanyDirectoryFresh(refreshedAt) ? 'unverified' : 'unverifiable');
        })
        .catch(() => {});
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [companyName, selectedLocality, recheckNonce]);

  // "Did you mean…?" hint: existing clients sharing a distinctive word with
  // the typed name, in any city. Advisory only; runs as soon as a name is
  // typed so the agent sees it before even picking the city.
  useEffect(() => {
    const name = companyName.trim();
    if (!name) return; // render ignores stale results while the name is empty
    let cancelled = false;
    const timer = setTimeout(() => {
      checkSimilarCompanyWarnings(name, null)
        .then((warnings) => {
          if (!cancelled) setSimilarNames(warnings.similarNames);
        })
        .catch(() => {});
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [companyName]);

  async function handleCreate(): Promise<void> {
    if (!profileId) {
      Alert.alert('Not signed in', 'Sign in again before creating a client.');
      return;
    }
    setSaving(true);
    try {
      const city = selectedLocality?.name.trim() ?? '';
      await createClient({ companyName, city, agentId: profileId });
      showToast('✓ Client created — complete the info within 1 month');
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace(routes.clientList());
      }
    } catch (err) {
      if (err instanceof AccountSuspendedError) {
        // Batch 5 Slice 2 (ADR-051): route to AccountSuspendedScreen instead
        // of showing a generic save error — never swallow this silently.
        markSuspended();
      } else if (err instanceof DuplicateCompanyNameError) {
        setDupState('duplicate');
        Alert.alert('Duplicate', err.message);
      } else if (err instanceof DuplicateCheckUnavailableError) {
        setDupState('unverifiable');
        Alert.alert("Can't check for duplicates", err.message);
      } else {
        Alert.alert('Error', (err as Error).message);
      }
    } finally {
      setSaving(false);
    }
  }

  const canCreate = (dupState === 'available' || dupState === 'unverified') && selectedLocality !== null && !saving;

  return (
    <YStack flex={1} backgroundColor={BIZLINK_COLORS.canvas} paddingTop={insets.top}>
      <BizTopBar title="New Client" fallbackHref={routes.clientList()} />
      <KeyboardAwareScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
        <BizCard flat marginBottom="$4">
          <XStack gap="$2" alignItems="center">
            <ClipboardList size={15} color={BIZLINK_COLORS.text} strokeWidth={1.75} />
            <Text fontSize={13} fontFamily={BIZLINK_FONTS.semibold} color={BIZLINK_COLORS.text}>Create a client in two steps</Text>
          </XStack>
          <Text fontSize={13} fontFamily={BIZLINK_FONTS.medium} color={BIZLINK_COLORS.muted} marginTop="$1">
            Only the company name and the city you picked are needed for now. You
            have <Text fontFamily={BIZLINK_FONTS.semibold} color={BIZLINK_COLORS.text}>1 month</Text> to
            complete the rest of the info, or finish it at the first meeting.
          </Text>
        </BizCard>

        <BizField
          label="COMPANY NAME *"
          value={companyName}
          onChangeText={setCompanyName}
          placeholder="e.g. Oracle Petroleum"
          maxLength={COMPANY_NAME_MAX_LENGTH}
          hint={
            <DuplicateHints
              dupState={dupState}
              directoryRefreshedAt={directoryRefreshedAt}
              similarNames={companyName.trim() ? similarNames : []}
              onRecheck={() => setRecheckNonce((n) => n + 1)}
            />
          }
        />

        <YStack marginBottom="$3.5" gap="$1.5">
          <Text fontSize={11} fontFamily={BIZLINK_FONTS.medium} color={BIZLINK_COLORS.muted} letterSpacing={0.4}>
            CITY / MUNICIPALITY *
          </Text>
          <CityMunicipalitySelector value={selectedLocality} onSelect={setSelectedLocality} />
        </YStack>

        <XStack gap="$2" alignItems="flex-start" marginBottom="$3">
          <Info size={14} color={BIZLINK_COLORS.muted} strokeWidth={1.75} style={{ marginTop: 2 }} />
          <Text fontSize={13} fontFamily={BIZLINK_FONTS.medium} color={BIZLINK_COLORS.muted} flex={1}>
            Pick the city from the list. Free text can't be saved.
          </Text>
        </XStack>

        <XStack gap="$2" alignItems="flex-start" marginBottom="$4">
          <Lightbulb size={14} color={BIZLINK_COLORS.muted} strokeWidth={1.75} style={{ marginTop: 2 }} />
          <Text fontSize={13} fontFamily={BIZLINK_FONTS.medium} color={BIZLINK_COLORS.muted} flex={1}>
            Duplicates aren't allowed — but the same company can appear with a different area, e.g.
            &quot;Oracle Petroleum (Bataan)&quot; and &quot;Oracle Petroleum (Pampanga)&quot;.
          </Text>
        </XStack>

        <BizButton
          label={saving ? 'Creating…' : 'Create client'}
          onPress={handleCreate}
          disabled={!canCreate}
          icon={saving ? <Spinner color={BIZLINK_ON_INK.solid} /> : undefined}
        />
        <Text fontSize={13} fontFamily={BIZLINK_FONTS.medium} color={BIZLINK_COLORS.muted} textAlign="center" marginTop="$3">
          Gagana kahit OFFLINE — sa sync queue mapupunta.
        </Text>
      </KeyboardAwareScrollView>
    </YStack>
  );
}

function HintPill({ tone, children }: { tone: 'ok' | 'warn' | 'error'; children: ReactNode }) {
  const BIZLINK_COLORS = useBizlinkColors();
  const background = tone === 'ok' ? BIZLINK_COLORS.tintA : tone === 'warn' ? BIZLINK_COLORS.soft : BIZLINK_COLORS.tintB;
  const color = tone === 'ok' ? BIZLINK_COLORS.ink : tone === 'warn' ? BIZLINK_COLORS.orange : BIZLINK_COLORS.red;
  return (
    <Text
      fontSize={11.5}
      fontFamily={BIZLINK_FONTS.semibold}
      backgroundColor={background}
      color={color}
      borderRadius={14}
      paddingHorizontal={13}
      paddingVertical={9}
    >
      {children}
    </Text>
  );
}

interface DuplicateHintsProps {
  dupState: DupState;
  directoryRefreshedAt: string | null;
  similarNames: string[];
  onRecheck: () => void;
}

function DuplicateHints({ dupState, directoryRefreshedAt, similarNames, onRecheck }: DuplicateHintsProps) {
  const BIZLINK_COLORS = useBizlinkColors();
  const age = formatDirectoryAge(directoryRefreshedAt);
  const showSimilar = similarNames.length > 0 && dupState !== 'duplicate';
  if (dupState === 'idle' || dupState === 'checking') {
    if (!showSimilar) return null;
  }
  return (
    <YStack gap="$1.5">
      {dupState === 'duplicate' ? (
        <HintPill tone="error">A client with this name already exists in this city — duplicates aren&apos;t allowed.</HintPill>
      ) : dupState === 'available' ? (
        <HintPill tone="ok">✓ This name is available.</HintPill>
      ) : dupState === 'unverified' ? (
        <HintPill tone="warn">
          Couldn&apos;t reach the server — checked against this phone&apos;s client list (updated {age}) only.
        </HintPill>
      ) : dupState === 'unverifiable' ? (
        <YStack gap="$1">
          <HintPill tone="error">
            Can&apos;t check for duplicates: the server can&apos;t be reached and this phone&apos;s client list is{' '}
            {directoryRefreshedAt ? `from ${age}` : 'not downloaded yet'}. Connect to the internet first.
          </HintPill>
          <Pressable onPress={onRecheck} hitSlop={8} accessibilityRole="button">
            <Text fontSize={12} fontFamily={BIZLINK_FONTS.semibold} color={BIZLINK_COLORS.brand} paddingHorizontal={4}>
              Check again
            </Text>
          </Pressable>
        </YStack>
      ) : null}
      {showSimilar ? (
        <HintPill tone="warn">
          Similar existing clients: {similarNames.join(', ')}. Make sure this isn&apos;t one of them.
        </HintPill>
      ) : null}
    </YStack>
  );
}
