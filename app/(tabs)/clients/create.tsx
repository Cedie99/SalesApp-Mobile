import { useEffect, useState, type ReactNode } from 'react';
import { Alert, Pressable, ScrollView } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { ClipboardList, Info, Lightbulb } from 'lucide-react-native';
import { Spinner, Text, XStack, YStack } from 'tamagui';
import { useSession } from '../../../lib/session-store';
import {
  checkCompanyNameDuplicate,
  createClient,
  DuplicateCheckUnavailableError,
  DuplicateCompanyNameError,
  getCompanyDirectoryRefreshedAt,
} from '../../../lib/client-service';
import { confirmationKey, type ClientMatches } from '../../../lib/client-match';
import { findClientMatches } from '../../../lib/client-match-lookup';
import { formatDirectoryAge, isCompanyDirectoryFresh } from '../../../lib/company-directory-freshness';
import { AccountSuspendedError } from '../../../lib/app-lock/account-status';
import { useBizlinkColors, BIZLINK_FONTS, BIZLINK_ON_INK } from '../../../lib/theme';
import { showToast } from '../../../lib/toast';
import { ClientExistsNotice, SimilarClientsNotice } from '../../../components/bizlink/ClientExistsNotice';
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
// createClient() enforces the same rule at write time. 'verifying': nothing on
// this phone matches and the server is still being asked; Create is allowed.
type DupState = 'idle' | 'checking' | 'duplicate' | 'verifying' | 'available' | 'unverified' | 'unverifiable';

const NO_MATCHES: ClientMatches = { exact: null, related: [] };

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
  const [matches, setMatches] = useState<ClientMatches>(NO_MATCHES);
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Debounced duplicate check (T-005, B-020). Matches on this phone (its own
  // clients + the downloaded company directory) are looked up as soon as a name
  // is typed, before a city is picked, so the agent sees "already exists" as
  // early as possible. The button gates on that local result only, so it never
  // waits on the server round-trip (up to 8s); createClient() re-runs the full
  // check as the actual write-time gate.
  useEffect(() => {
    const name = companyName.trim();
    const cityValue = selectedLocality?.name.trim() ?? '';
    setDupState(name && cityValue ? 'checking' : 'idle');
    if (!name) return; // render ignores stale matches while the name is empty
    let cancelled = false;
    async function check(): Promise<void> {
      const found = await findClientMatches(name, cityValue || null);
      if (cancelled) return;
      setMatches(found);
      if (!cityValue) return;
      if (found.exact) {
        setDupState('duplicate');
        return;
      }
      setDupState('verifying');
      const result = await checkCompanyNameDuplicate(name, cityValue);
      if (cancelled) return;
      if (result !== 'unknown') {
        setDupState(result);
        return;
      }
      const refreshedAt = await getCompanyDirectoryRefreshedAt();
      if (cancelled) return;
      setDirectoryRefreshedAt(refreshedAt);
      setDupState(isCompanyDirectoryFresh(refreshedAt) ? 'unverified' : 'unverifiable');
    }
    const timer = setTimeout(() => {
      check().catch((err) => console.error('[create-client] duplicate check failed:', err));
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [companyName, selectedLocality, recheckNonce]);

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
        Alert.alert('This client already exists', `${companyName.trim()}, ${selectedLocality?.name.trim() ?? ''}\n\nYou can't create it again.`);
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

  const related = companyName.trim() ? matches.related : [];
  const toConfirm = confirmationKey(companyName, related);
  const confirmed = toConfirm !== null && toConfirm === confirmedKey;
  const canCreate =
    (dupState === 'verifying' || dupState === 'available' || dupState === 'unverified') &&
    (toConfirm === null || confirmed) &&
    selectedLocality !== null &&
    !saving;

  function viewClient(clientId: string): void {
    router.push(routes.clientDetail(clientId));
  }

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
            dupState === 'duplicate' ? (
              <ClientExistsNotice
                typedName={companyName}
                typedCity={selectedLocality?.name ?? ''}
                match={matches.exact}
                profileId={profileId}
                onView={viewClient}
              />
            ) : (
              <YStack gap="$1.5">
                {related.length > 0 ? (
                  <SimilarClientsNotice
                    related={related}
                    needsConfirmation={toConfirm !== null}
                    confirmed={confirmed}
                    onConfirm={() => setConfirmedKey(toConfirm)}
                    onView={viewClient}
                  />
                ) : null}
                <DuplicateHints
                  dupState={dupState}
                  directoryRefreshedAt={directoryRefreshedAt}
                  needsConfirmation={toConfirm !== null && !confirmed}
                  onRecheck={() => setRecheckNonce((n) => n + 1)}
                />
              </YStack>
            )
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
  /** Don't say "available" while the agent still has to confirm a similar client. */
  needsConfirmation: boolean;
  onRecheck: () => void;
}

function DuplicateHints({ dupState, directoryRefreshedAt, needsConfirmation, onRecheck }: DuplicateHintsProps) {
  const BIZLINK_COLORS = useBizlinkColors();
  const age = formatDirectoryAge(directoryRefreshedAt);
  if (dupState === 'idle' || dupState === 'duplicate') return null;
  if (needsConfirmation && dupState !== 'unverifiable') return null;
  return (
    <YStack gap="$1.5">
      {dupState === 'checking' || dupState === 'verifying' ? (
        <HintPill tone="warn">Checking if this client already exists…</HintPill>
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
    </YStack>
  );
}
