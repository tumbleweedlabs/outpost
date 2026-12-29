jest.mock('expo-application', () => ({
  applicationId: null,
  applicationName: null,
  nativeApplicationVersion: null,
  nativeBuildVersion: null,
  androidId: null,
  getAndroidId: () => null,
  getInstallationTimeAsync: jest.fn(async () => null),
  getLastUpdateTimeAsync: jest.fn(async () => null),
  getIosIdForVendorAsync: jest.fn(async () => null),
  getIosApplicationReleaseTypeAsync: jest.fn(async () => 0),
  getIosPushNotificationServiceEnvironmentAsync: jest.fn(async () => null),
}));

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
  getStringAsync: jest.fn(async () => ''),
  hasStringAsync: jest.fn(async () => false),
}));

jest.mock('expo-updates', () => {
  const UpdateCheckResultNotAvailableReason = {
    NO_UPDATE_AVAILABLE_ON_SERVER: 'noUpdateAvailableOnServer',
    UPDATE_REJECTED_BY_SELECTION_POLICY: 'updateRejectedBySelectionPolicy',
    UPDATE_PREVIOUSLY_FAILED: 'updatePreviouslyFailed',
    ROLLBACK_REJECTED_BY_SELECTION_POLICY: 'rollbackRejectedBySelectionPolicy',
    ROLLBACK_NO_EMBEDDED: 'rollbackNoEmbeddedConfiguration',
  };

  const UpdatesLogEntryCode = {
    NONE: 'None',
    NO_UPDATES_AVAILABLE: 'NoUpdatesAvailable',
    UPDATE_ASSETS_NOT_AVAILABLE: 'UpdateAssetsNotAvailable',
    UPDATE_SERVER_UNREACHABLE: 'UpdateServerUnreachable',
    UPDATE_HAS_INVALID_SIGNATURE: 'UpdateHasInvalidSignature',
    UPDATE_CODE_SIGNING_ERROR: 'UpdateCodeSigningError',
    UPDATE_FAILED_TO_LOAD: 'UpdateFailedToLoad',
    ASSETS_FAILED_TO_LOAD: 'AssetsFailedToLoad',
    JS_RUNTIME_ERROR: 'JSRuntimeError',
    INITIALIZATION_ERROR: 'InitializationError',
    UNKNOWN: 'Unknown',
  };

  const UpdatesLogEntryLevel = {
    TRACE: 'trace',
    DEBUG: 'debug',
    INFO: 'info',
    WARN: 'warn',
    ERROR: 'error',
    FATAL: 'fatal',
  };

  const UpdatesCheckAutomaticallyValue = {
    ON_LOAD: 'ON_LOAD',
    ON_ERROR_RECOVERY: 'ON_ERROR_RECOVERY',
    WIFI_ONLY: 'WIFI_ONLY',
    NEVER: 'NEVER',
  };

  const UpdateInfoType = {
    NEW: 'new',
    ROLLBACK: 'rollback',
  };

  const latestContext = {
    isStartupProcedureRunning: false,
    isUpdateAvailable: false,
    isUpdatePending: false,
    isChecking: false,
    isDownloading: false,
    isRestarting: false,
    restartCount: 0,
    sequenceNumber: 0,
    downloadProgress: 0,
  };

  return {
    __esModule: true,
    isEnabled: false,
    updateId: null,
    channel: null,
    runtimeVersion: null,
    checkAutomatically: UpdatesCheckAutomaticallyValue.NEVER,
    localAssets: {},
    isEmergencyLaunch: false,
    emergencyLaunchReason: null,
    launchDuration: null,
    isEmbeddedLaunch: true,
    isUsingEmbeddedAssets: true,
    manifest: {},
    createdAt: null,
    UpdateCheckResultNotAvailableReason,
    UpdatesLogEntryCode,
    UpdatesLogEntryLevel,
    UpdatesCheckAutomaticallyValue,
    UpdateInfoType,
    latestContext,
    checkForUpdateAsync: jest.fn(async () => ({
      isAvailable: false,
      manifest: undefined,
      isRollBackToEmbedded: false,
      reason: UpdateCheckResultNotAvailableReason.NO_UPDATE_AVAILABLE_ON_SERVER,
    })),
    fetchUpdateAsync: jest.fn(async () => ({
      isNew: false,
      manifest: undefined,
      isRollBackToEmbedded: false,
    })),
    reloadAsync: jest.fn(async () => undefined),
    getExtraParamsAsync: jest.fn(async () => ({})),
    setExtraParamAsync: jest.fn(async () => undefined),
    readLogEntriesAsync: jest.fn(async () => []),
    clearLogEntriesAsync: jest.fn(async () => undefined),
    setUpdateURLAndRequestHeadersOverride: jest.fn(),
    setUpdateRequestHeadersOverride: jest.fn(),
    showReloadScreen: jest.fn(async () => undefined),
    hideReloadScreen: jest.fn(async () => undefined),
    addUpdatesStateChangeListener: jest.fn(() => ({ remove: jest.fn() })),
    emitTestStateChangeEvent: jest.fn(),
    resetLatestContext: jest.fn(),
    useUpdates: jest.fn(() => ({
      currentlyRunning: {
        updateId: undefined,
        channel: undefined,
        createdAt: undefined,
        isEmbeddedLaunch: true,
        isEmergencyLaunch: false,
        emergencyLaunchReason: null,
        launchDuration: undefined,
        manifest: {},
        runtimeVersion: undefined,
      },
      isStartupProcedureRunning: false,
      availableUpdate: undefined,
      downloadedUpdate: undefined,
      isUpdateAvailable: false,
      isUpdatePending: false,
      isChecking: false,
      isDownloading: false,
      isRestarting: false,
      restartCount: 0,
      checkError: undefined,
      downloadError: undefined,
      lastCheckForUpdateTimeSinceRestart: undefined,
      downloadProgress: undefined,
    })),
  };
});

jest.mock('react-native-keyboard-controller', () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('react-native-keyboard-controller/jest'),
);

jest.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => fn(...args),
  scheduleOnUI: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => fn(...args),
  runOnJS:
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      fn(...args),
  runOnUI:
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      fn(...args),
  runOnUISync: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => fn(...args),
  runOnUIAsync: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
    Promise.resolve(fn(...args)),
  executeOnUIRuntimeSync:
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      fn(...args),
  isWorkletFunction: () => true,
  getCurrentThreadId: () => 0,
}));

jest.mock('react-native-reanimated', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const RN = require('react-native') as typeof import('react-native');

  const Animated = {
    View: RN.View,
    Text: RN.Text,
    Image: RN.Image,
    ScrollView: RN.ScrollView,
    FlatList: RN.FlatList,
    createAnimatedComponent: <T>(Component: T): T => Component,
  };

  const withSpring = jest.fn(
    (
      toValue: number,
      _config?: Record<string, unknown>,
      callback?: (finished?: boolean, current?: number) => void,
    ) => {
      callback?.(true, toValue);
      return toValue;
    },
  );

  const withTiming = jest.fn(
    (
      toValue: number,
      _config?: Record<string, unknown>,
      callback?: (finished?: boolean, current?: number) => void,
    ) => {
      callback?.(true, toValue);
      return toValue;
    },
  );

  const cancelAnimation = jest.fn();

  return {
    __esModule: true,
    default: Animated,
    Animated,
    useSharedValue: <T>(initialValue: T) => {
      const ref = React.useRef<{ value: T } | null>(null);
      if (ref.current === null) {
        ref.current = { value: initialValue };
      }
      return ref.current;
    },
    useAnimatedStyle: <T>(updater: () => T): T => updater(),
    useDerivedValue: <T>(updater: () => T) => ({ value: updater() }),
    withSpring,
    withTiming,
    withDelay: (_delayMs: number, value: unknown) => value,
    withSequence: (...values: unknown[]) => values[values.length - 1],
    cancelAnimation,
    runOnJS:
      (fn: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) =>
        fn(...args),
    runOnUI:
      (fn: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) =>
        fn(...args),
    interpolate: (value: number, input: readonly number[], output: readonly number[]) => {
      const inMin = input[0] ?? 0;
      const inMax = input[input.length - 1] ?? 1;
      const outMin = output[0] ?? 0;
      const outMax = output[output.length - 1] ?? 1;
      if (inMax === inMin) {
        return outMin;
      }
      const ratio = (value - inMin) / (inMax - inMin);
      return outMin + ratio * (outMax - outMin);
    },
    Extrapolation: {
      CLAMP: 'clamp',
      EXTEND: 'extend',
      IDENTITY: 'identity',
    },
    ReduceMotion: {
      System: 'system',
      Always: 'always',
      Never: 'never',
    },
  };
});

jest.mock('react-native-gesture-handler', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const RN = require('react-native') as typeof import('react-native');

  type MockGesture = {
    readonly type: string;
    readonly config: Record<string, unknown>;
    readonly handlers: Record<string, (...args: unknown[]) => unknown>;
    toGestureArray: () => MockGesture[];
  } & Record<string, unknown>;

  const registry = new Map<string, MockGesture>();

  function createMockGesture(type: string): MockGesture {
    const config: Record<string, unknown> = { enabled: true };
    const handlers: Record<string, (...args: unknown[]) => unknown> = {};

    const gesture: MockGesture = {
      type,
      config,
      handlers,
      toGestureArray() {
        return [gesture];
      },
      activeOffsetX(offset: number | [number, number]) {
        if (Array.isArray(offset)) {
          config.activeOffsetXStart = offset[0];
          config.activeOffsetXEnd = offset[1];
        } else if (offset < 0) {
          config.activeOffsetXStart = offset;
        } else {
          config.activeOffsetXEnd = offset;
        }
        config.activeOffsetX = offset;
        return gesture;
      },
      activeOffsetY(offset: number | [number, number]) {
        config.activeOffsetY = offset;
        return gesture;
      },
      failOffsetX(offset: number | [number, number]) {
        config.failOffsetX = offset;
        return gesture;
      },
      failOffsetY(offset: number | [number, number]) {
        config.failOffsetY = offset;
        return gesture;
      },
      hitSlop(value: unknown) {
        config.hitSlop = value;
        return gesture;
      },
      enabled(value: boolean) {
        config.enabled = value;
        return gesture;
      },
      shouldCancelWhenOutside(value: boolean) {
        config.shouldCancelWhenOutside = value;
        return gesture;
      },
      runOnJS(value: boolean) {
        config.runOnJS = value;
        return gesture;
      },
      cancelsTouchesInView(value: boolean) {
        config.cancelsTouchesInView = value;
        return gesture;
      },
      manualActivation(value: boolean) {
        config.manualActivation = value;
        return gesture;
      },
      minDistance(value: number) {
        config.minDistance = value;
        return gesture;
      },
      minDuration(value: number) {
        config.minDuration = value;
        return gesture;
      },
      maxDistance(value: number) {
        config.maxDistance = value;
        return gesture;
      },
      maxDuration(value: number) {
        config.maxDuration = value;
        return gesture;
      },
      numberOfTaps(value: number) {
        config.numberOfTaps = value;
        return gesture;
      },
      minPointers(value: number) {
        config.minPointers = value;
        return gesture;
      },
      maxPointers(value: number) {
        config.maxPointers = value;
        return gesture;
      },
      activateAfterLongPress(value: number) {
        config.activateAfterLongPress = value;
        return gesture;
      },
      withRef(ref: { current: unknown }) {
        config.ref = ref;
        if (ref) {
          ref.current = gesture;
        }
        return gesture;
      },
      withTestId(id: string) {
        config.testId = id;
        return gesture;
      },
      simultaneousWithExternalGesture(...external: unknown[]) {
        const existing = (config.simultaneousWith as unknown[] | undefined) ?? [];
        config.simultaneousWith = [...existing, ...external];
        return gesture;
      },
      blocksExternalGesture(...external: unknown[]) {
        const existing = (config.blocksHandlers as unknown[] | undefined) ?? [];
        config.blocksHandlers = [...existing, ...external];
        return gesture;
      },
      requireExternalGestureToFail(...external: unknown[]) {
        const existing = (config.requireToFail as unknown[] | undefined) ?? [];
        config.requireToFail = [...existing, ...external];
        return gesture;
      },
      onBegin(cb: (...args: unknown[]) => unknown) {
        handlers.onBegin = cb;
        return gesture;
      },
      onStart(cb: (...args: unknown[]) => unknown) {
        handlers.onStart = cb;
        return gesture;
      },
      onUpdate(cb: (...args: unknown[]) => unknown) {
        handlers.onUpdate = cb;
        return gesture;
      },
      onChange(cb: (...args: unknown[]) => unknown) {
        handlers.onChange = cb;
        return gesture;
      },
      onEnd(cb: (...args: unknown[]) => unknown) {
        handlers.onEnd = cb;
        return gesture;
      },
      onFinalize(cb: (...args: unknown[]) => unknown) {
        handlers.onFinalize = cb;
        return gesture;
      },
      onTouchesDown(cb: (...args: unknown[]) => unknown) {
        handlers.onTouchesDown = cb;
        return gesture;
      },
      onTouchesMove(cb: (...args: unknown[]) => unknown) {
        handlers.onTouchesMove = cb;
        return gesture;
      },
      onTouchesUp(cb: (...args: unknown[]) => unknown) {
        handlers.onTouchesUp = cb;
        return gesture;
      },
      onTouchesCancelled(cb: (...args: unknown[]) => unknown) {
        handlers.onTouchesCancelled = cb;
        return gesture;
      },
    };
    return gesture;
  }

  function createComposedGesture(type: string, gestures: readonly MockGesture[]) {
    return {
      type,
      gestures,
      toGestureArray() {
        return gestures.flatMap((g) =>
          typeof g.toGestureArray === 'function' ? g.toGestureArray() : [g],
        );
      },
    };
  }

  const Gesture = {
    Pan: () => createMockGesture('Pan'),
    Tap: () => createMockGesture('Tap'),
    LongPress: () => createMockGesture('LongPress'),
    Fling: () => createMockGesture('Fling'),
    Pinch: () => createMockGesture('Pinch'),
    Rotation: () => createMockGesture('Rotation'),
    Native: () => createMockGesture('Native'),
    Manual: () => createMockGesture('Manual'),
    Hover: () => createMockGesture('Hover'),
    Simultaneous: (...gestures: MockGesture[]) => createComposedGesture('Simultaneous', gestures),
    Race: (...gestures: MockGesture[]) => createComposedGesture('Race', gestures),
    Exclusive: (...gestures: MockGesture[]) => createComposedGesture('Exclusive', gestures),
  };

  function GestureDetector({
    gesture,
    children,
  }: {
    readonly gesture?: MockGesture;
    readonly children?: React.ReactNode;
  }) {
    if (gesture && typeof gesture.toGestureArray === 'function') {
      for (const item of gesture.toGestureArray()) {
        const id = item.config.testId;
        if (typeof id === 'string' && id.length > 0) {
          registry.set(id, item);
        }
      }
    }

    React.useEffect(() => {
      const entries: { id: string; item: MockGesture }[] = [];
      if (gesture && typeof gesture.toGestureArray === 'function') {
        for (const item of gesture.toGestureArray()) {
          const id = item.config.testId;
          if (typeof id === 'string' && id.length > 0) {
            registry.set(id, item);
            entries.push({ id, item });
          }
        }
      }
      return () => {
        for (const { id, item } of entries) {
          if (registry.get(id) === item) {
            registry.delete(id);
          }
        }
      };
    }, [gesture]);

    return React.createElement(React.Fragment, null, children);
  }

  function GestureHandlerRootView({ children, ...props }: React.ComponentProps<typeof RN.View>) {
    return React.createElement(RN.View, props, children);
  }

  return {
    __esModule: true,
    Gesture,
    GestureDetector,
    GestureHandlerRootView,
    State: {
      UNDETERMINED: 0,
      FAILED: 1,
      BEGAN: 2,
      CANCELLED: 3,
      ACTIVE: 4,
      END: 5,
    },
    Directions: {
      RIGHT: 1,
      LEFT: 2,
      UP: 4,
      DOWN: 8,
    },
    ScrollView: RN.ScrollView,
    FlatList: RN.FlatList,
    Pressable: RN.Pressable,
    TouchableOpacity: RN.TouchableOpacity,
    TouchableHighlight: RN.TouchableHighlight,
    TouchableWithoutFeedback: RN.TouchableWithoutFeedback,
    BaseButton: RN.Pressable,
    RectButton: RN.Pressable,
    BorderlessButton: RN.Pressable,
    RawButton: RN.Pressable,
    __getMockGestureByTestId: (testId: string) => registry.get(testId),
    __fireMockPanGesture: (
      testId: string,
      steps: {
        readonly beginX?: number;
        readonly updates?: readonly {
          readonly translationX: number;
          readonly velocityX?: number;
        }[];
        readonly end: { readonly translationX: number; readonly velocityX?: number };
        readonly success?: boolean;
      },
    ) => {
      const gesture = registry.get(testId);
      if (!gesture) {
        throw new Error(`Expected mock Gesture.Pan with testId "${testId}"`);
      }
      const startX = steps.beginX ?? 120;
      const success = steps.success ?? true;
      gesture.handlers.onBegin?.({ x: startX, y: 24, absoluteX: startX, absoluteY: 120 });
      gesture.handlers.onStart?.({
        x: startX,
        y: 24,
        absoluteX: startX,
        absoluteY: 120,
        translationX: 0,
        translationY: 0,
        velocityX: 0,
        velocityY: 0,
      });
      for (const update of steps.updates ?? []) {
        gesture.handlers.onUpdate?.({
          x: startX + update.translationX,
          y: 24,
          absoluteX: startX + update.translationX,
          absoluteY: 120,
          translationX: update.translationX,
          translationY: 0,
          velocityX: update.velocityX ?? 0,
          velocityY: 0,
        });
      }
      const endEvent = {
        x: startX + steps.end.translationX,
        y: 24,
        absoluteX: startX + steps.end.translationX,
        absoluteY: 120,
        translationX: steps.end.translationX,
        translationY: 0,
        velocityX: steps.end.velocityX ?? 0,
        velocityY: 0,
      };
      gesture.handlers.onEnd?.(endEvent, success);
      gesture.handlers.onFinalize?.(endEvent, success);
    },
    __clearMockGestures: () => registry.clear(),
  };
});
