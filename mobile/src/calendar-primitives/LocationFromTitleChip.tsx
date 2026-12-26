import { MapPin, X } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

export interface LocationFromTitleChipProps {
  readonly suggestedLocation: string | null;
  readonly onAccept: (location: string) => void;
  readonly onDismiss: () => void;
  readonly testID?: string;
}

/**
 * Compact opt-in chip (`Use "<place>" as location?`) shown beneath the event
 * Title in Mobile Calendar Quick-create and Full Event Editor when Location is
 * empty and the Instance title extractor detects a place phrase (Spec #1426).
 *
 * Honors `effectiveSurface` (`'phone' | 'flat'`) on native tablets per ADR-0035
 * and uses strictly palette theme tokens (zero hardcoded colors).
 */
export function LocationFromTitleChip({
  suggestedLocation,
  onAccept,
  onDismiss,
  testID = 'calendar-location-from-title-chip',
}: LocationFromTitleChipProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, typography } = theme;

  const trimmed = suggestedLocation?.trim();
  if (!trimmed) {
    return null;
  }

  const chipRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;

  return (
    <View
      testID={testID}
      style={[
        styles.container,
        {
          backgroundColor: colors.bgSubtle,
          borderColor: colors.borderHairline,
          borderRadius: chipRadius,
        },
      ]}
    >
      <Pressable
        testID={`${testID}-accept`}
        onPress={() => onAccept(trimmed)}
        hitSlop={4}
        accessibilityRole="button"
        accessibilityLabel={`Use "${trimmed}" as location`}
        style={({ pressed }) => [
          styles.acceptArea,
          {
            borderRadius: chipRadius,
            backgroundColor: pressed ? colors.bgHover : 'transparent',
          },
        ]}
      >
        <MapPin size={14} color={colors.accent} strokeWidth={2} />
        <Text
          numberOfLines={2}
          style={[typography.caption, styles.label, { color: colors.textPrimary }]}
        >
          {`Use "${trimmed}" as location?`}
        </Text>
      </Pressable>
      <Pressable
        testID={`${testID}-dismiss`}
        onPress={onDismiss}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel="Dismiss location suggestion"
        style={({ pressed }) => [
          styles.dismissButton,
          {
            borderRadius: chipRadius,
            backgroundColor: pressed ? colors.bgHover : 'transparent',
          },
        ]}
      >
        <X size={14} color={colors.textMuted} strokeWidth={2} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    minHeight: designChromeMetrics.touchTargetMin,
    paddingLeft: 10,
    paddingRight: 2,
    gap: 4,
  },
  acceptArea: {
    flex: 1,
    minWidth: 0,
    minHeight: designChromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 8,
  },
  label: {
    flex: 1,
    minWidth: 0,
    fontWeight: '500',
  },
  dismissButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
