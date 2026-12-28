import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  Dimensions,
  FlatList,
  findNodeHandle,
  Keyboard,
  Platform,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type FlatListProps,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

type ScrollResponder = {
  scrollResponderScrollNativeHandleToKeyboard?: (
    nodeHandle: number,
    additionalOffset?: number,
    preventNegativeScrollOffset?: boolean,
  ) => void;
};

type Scrollable = {
  scrollTo?: (options: { y: number; animated: boolean }) => void;
  scrollToOffset?: (options: { offset: number; animated: boolean }) => void;
};

type Measurable = {
  measureInWindow?: (callback: (x: number, y: number, width: number, height: number) => void) => void;
};

/** Space kept between the focused field's bottom edge and the keyboard's top edge. */
const KEYBOARD_GAP = 16;

/**
 * Wait after a padding re-render before scrolling, so the new content end is
 * laid out (otherwise the scroll is clamped to the old end).
 */
const SCROLL_AFTER_LAYOUT_MS = 60;

interface KeyboardSpaceProps {
  /**
   * Android only: pads the content's bottom by the keyboard height while it
   * is open. With edge-to-edge on (gradle.properties `edgeToEdgeEnabled`),
   * `adjustResize` no longer shrinks the window for the keyboard, so a field
   * near the end of the content (e.g. Record Meeting's Remarks, directly
   * above Save) had no scroll room left and stayed hidden behind it. Pass
   * false for a screen that already makes its own keyboard room (login.tsx).
   */
  keyboardSpacer?: boolean;
}

/** iOS path: React Native's own scroll-to-keyboard, which is correct there. */
function callScrollResponder(responder: object | null, nodeHandle: number) {
  if (!responder) return;
  const candidate = responder as ScrollResponder & { getScrollResponder?: () => object };
  const nested = candidate.getScrollResponder?.();
  const target = nested ?? candidate;
  if ('scrollResponderScrollNativeHandleToKeyboard' in target) {
    const method = target.scrollResponderScrollNativeHandleToKeyboard;
    if (typeof method === 'function') method(nodeHandle, 32, true);
  }
}

/** Adds `space` on top of whatever bottom padding the caller's content style already has. */
function withKeyboardSpace(style: StyleProp<ViewStyle>, space: number): StyleProp<ViewStyle> {
  if (space <= 0) return style;
  const flat = StyleSheet.flatten(style) ?? {};
  const base = flat.paddingBottom ?? flat.paddingVertical ?? flat.padding ?? 0;
  return [style, { paddingBottom: (typeof base === 'number' ? base : 0) + space }];
}

function useKeyboardAwareResponder<T extends object>(
  keyboardSpacer: boolean,
  onScroll: ((event: NativeSyntheticEvent<NativeScrollEvent>) => void) | null | undefined,
) {
  const ref = useRef<T & ScrollResponder>(null);
  const scrollY = useRef(0);
  /** Window-space Y of the keyboard's top edge while it is open, else null. */
  const keyboardTop = useRef<number | null>(null);
  const [keyboardSpace, setKeyboardSpace] = useState(0);

  const scrollToY = useCallback((y: number) => {
    const target = ref.current as Scrollable | null;
    if (!target) return;
    if (typeof target.scrollToOffset === 'function') target.scrollToOffset({ offset: y, animated: true });
    else target.scrollTo?.({ y, animated: true });
  }, []);

  /**
   * Android: scroll just enough that the whole focused field sits above the
   * keyboard. Measures both in window coordinates. React Native's
   * scrollResponderScrollNativeHandleToKeyboard mixes content-relative and
   * screen coordinates, so it falls short by everything above the scroll view
   * (status bar + top bar). That left Remarks hidden behind the keyboard.
   */
  const revealFocusedInput = useCallback(() => {
    if (Platform.OS !== 'android') return;
    const top = keyboardTop.current;
    if (top === null) return;
    const focused = TextInput.State.currentlyFocusedInput?.() as Measurable | null;
    if (!focused || typeof focused.measureInWindow !== 'function') return;
    focused.measureInWindow((_x, y, _width, height) => {
      const overlap = y + height + KEYBOARD_GAP - top;
      if (overlap > 0) scrollToY(scrollY.current + overlap);
    });
  }, [scrollToY]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollY.current = event.nativeEvent.contentOffset.y;
      onScroll?.(event);
    },
    [onScroll],
  );

  useEffect(() => {
    const useSpacer = keyboardSpacer && Platform.OS === 'android';
    const show = Keyboard.addListener('keyboardDidShow', (event) => {
      const { screenY, height } = event.endCoordinates;
      keyboardTop.current = screenY > 0 ? screenY : Dimensions.get('window').height - height;
      // With the spacer, the scroll waits for the padded re-render (effect
      // below); scrolling now would still be capped by the old content end.
      if (useSpacer) setKeyboardSpace(height);
      else revealFocusedInput();
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      keyboardTop.current = null;
      setKeyboardSpace(0);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, [keyboardSpacer, revealFocusedInput]);

  useEffect(() => {
    if (keyboardSpace <= 0) return;
    const timer = setTimeout(revealFocusedInput, SCROLL_AFTER_LAYOUT_MS);
    return () => clearTimeout(timer);
  }, [keyboardSpace, revealFocusedInput]);

  /** Focus moved to another field while the keyboard is already open. */
  const onFocusCapture = useCallback(() => {
    setTimeout(() => {
      if (Platform.OS === 'android') {
        revealFocusedInput();
        return;
      }
      const focused = TextInput.State.currentlyFocusedInput?.();
      const nativeHandle = focused ? (findNodeHandle(focused as never) as number | null) : null;
      if (nativeHandle !== null) callScrollResponder(ref.current, Number(nativeHandle));
    }, 50);
  }, [revealFocusedInput]);

  return { ref, keyboardSpace, handleScroll, onFocusCapture };
}

export const KeyboardAwareScrollView = forwardRef<ScrollView, ScrollViewProps & KeyboardSpaceProps>(function KeyboardAwareScrollView(
  { keyboardSpacer = true, contentContainerStyle, onScroll, scrollEventThrottle = 16, ...props },
  forwardedRef,
) {
  const { ref, keyboardSpace, handleScroll, onFocusCapture } = useKeyboardAwareResponder<ScrollView>(keyboardSpacer, onScroll);
  useImperativeHandle(forwardedRef, () => ref.current as ScrollView, [ref]);
  return (
    <View style={{ flex: 1 }} onFocus={onFocusCapture}>
      <ScrollView
        ref={ref}
        contentContainerStyle={withKeyboardSpace(contentContainerStyle, keyboardSpace)}
        onScroll={handleScroll}
        scrollEventThrottle={scrollEventThrottle}
        {...props}
      />
    </View>
  );
});

export function KeyboardAwareFlatList<ItemT>({
  keyboardSpacer = true,
  contentContainerStyle,
  onScroll,
  scrollEventThrottle = 16,
  ...props
}: FlatListProps<ItemT> & KeyboardSpaceProps) {
  const { ref, keyboardSpace, handleScroll, onFocusCapture } = useKeyboardAwareResponder<FlatList<ItemT>>(keyboardSpacer, onScroll);
  return (
    <View style={{ flex: 1 }} onFocus={onFocusCapture}>
      <FlatList
        ref={ref}
        contentContainerStyle={withKeyboardSpace(contentContainerStyle, keyboardSpace)}
        onScroll={handleScroll}
        scrollEventThrottle={scrollEventThrottle}
        {...props}
      />
    </View>
  );
}
