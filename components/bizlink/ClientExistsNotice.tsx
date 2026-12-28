import { CircleAlert, OctagonX } from 'lucide-react-native';
import { Text, XStack, YStack } from 'tamagui';
import { useBizlinkColors, BIZLINK_FONTS } from '../../lib/theme';
import type { ClientCandidate, RelatedClient } from '../../lib/client-match';
import { BizButton } from './BizButton';

function nameWithCity(client: { company_name: string; city: string | null }): string {
  return client.city?.trim() ? `${client.company_name.trim()}, ${client.city.trim()}` : client.company_name.trim();
}

interface ClientExistsNoticeProps {
  /** What the agent typed, shown when the server knows the client but this phone doesn't. */
  typedName: string;
  typedCity: string;
  match: ClientCandidate | null;
  profileId: string | null;
  onView: (clientId: string) => void;
}

/** Create Client is blocked: same name, same city. */
export function ClientExistsNotice({ typedName, typedCity, match, profileId, onView }: ClientExistsNoticeProps) {
  const BIZLINK_COLORS = useBizlinkColors();
  // agent_id is only known for clients stored on this phone.
  const ownerId = match?.agent_id ?? null;
  const detail =
    ownerId !== null && ownerId === profileId
      ? 'It’s already in your client list, so you can’t create it again.'
      : ownerId !== null
        ? 'It’s handled by another agent, so you can’t create it again.'
        : 'It’s not in your client list, so another agent may be handling it. Contact your manager if you need access.';
  return (
    <YStack
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      backgroundColor={BIZLINK_COLORS.tintB}
      borderColor={BIZLINK_COLORS.red}
      borderWidth={1.5}
      borderRadius={16}
      padding={14}
      gap="$2"
    >
      <XStack gap="$2" alignItems="center">
        <OctagonX size={20} color={BIZLINK_COLORS.red} strokeWidth={2} />
        <Text flex={1} fontSize={16} fontFamily={BIZLINK_FONTS.semibold} color={BIZLINK_COLORS.red}>
          This client already exists
        </Text>
      </XStack>
      <Text fontSize={15} fontFamily={BIZLINK_FONTS.semibold} color={BIZLINK_COLORS.text}>
        {nameWithCity(match ?? { company_name: typedName, city: typedCity })}
      </Text>
      <Text fontSize={13} fontFamily={BIZLINK_FONTS.medium} color={BIZLINK_COLORS.text} lineHeight={19}>
        {detail}
      </Text>
      {match && ownerId !== null ? <BizButton small label="View client" onPress={() => onView(match.id)} /> : null}
    </YStack>
  );
}

interface SimilarClientsNoticeProps {
  related: RelatedClient[];
  needsConfirmation: boolean;
  confirmed: boolean;
  onConfirm: () => void;
  onView: (clientId: string) => void;
}

/** Same name in another city, or a similar name: the agent has to say it's a different client. */
export function SimilarClientsNotice({ related, needsConfirmation, confirmed, onConfirm, onView }: SimilarClientsNoticeProps) {
  const BIZLINK_COLORS = useBizlinkColors();
  const sameName = related.some((client) => client.kind === 'same');
  return (
    <YStack
      accessibilityLiveRegion="polite"
      backgroundColor={BIZLINK_COLORS.soft}
      borderColor={BIZLINK_COLORS.orange}
      borderWidth={needsConfirmation && !confirmed ? 1.5 : 0}
      borderRadius={16}
      padding={14}
      gap="$2"
    >
      <XStack gap="$2" alignItems="center">
        <CircleAlert size={18} color={BIZLINK_COLORS.orange} strokeWidth={2} />
        <Text flex={1} fontSize={14} fontFamily={BIZLINK_FONTS.semibold} color={BIZLINK_COLORS.text}>
          {sameName ? 'A client with this name already exists' : 'Did you mean one of these clients?'}
        </Text>
      </XStack>
      {related.map((client) => (
        <XStack key={client.id} gap="$2" alignItems="center">
          <Text flex={1} fontSize={13.5} fontFamily={BIZLINK_FONTS.medium} color={BIZLINK_COLORS.text}>
            {nameWithCity(client)}
          </Text>
          {client.agent_id !== null ? (
            <Text
              accessibilityRole="button"
              fontSize={13}
              fontFamily={BIZLINK_FONTS.semibold}
              color={BIZLINK_COLORS.brand}
              paddingVertical={8}
              paddingHorizontal={6}
              onPress={() => onView(client.id)}
            >
              View
            </Text>
          ) : null}
        </XStack>
      ))}
      {needsConfirmation && confirmed ? (
        <Text fontSize={13} fontFamily={BIZLINK_FONTS.semibold} color={BIZLINK_COLORS.brand}>
          ✓ You said this is a different client
        </Text>
      ) : needsConfirmation ? (
        <BizButton small variant="white" label="No, this is a different client" onPress={onConfirm} />
      ) : null}
    </YStack>
  );
}
