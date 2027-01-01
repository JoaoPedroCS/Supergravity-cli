import { useRef, useState } from "react";
import { Box, Text } from "ink";
import { useSafeInput } from "./input-adapter.js";
import { ModelArt, MODEL_ART_BIG_MIN_COLS } from "../mascot/ModelArt.js";
import { THEME_CYCLE, type LocalConfig, type LocalConfigPatch } from "../store/local-config.js";
import { AnimationClock, animationsEnabled, sharedAnimationClock, useAnimationTick } from "./animation-clock.js";
import { HintPreference, useShowHints } from "./hint-preference.js";
import { KeyHints } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { ThemeProvider, useTheme, type ThemeBackground } from "./theme.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

interface SetupProps {
  columns: number;
  rows: number;
  config: LocalConfig;
  modelId: string;
  detectedBackground: ThemeBackground;
  firstLaunch: boolean;
  notice: string | null;
  onFinish: (patch?: LocalConfigPatch) => void;
}

function Sample({
  compact,
  clock,
  moving,
  narrow,
}: {
  narrow: boolean;
  compact: boolean;
  clock: AnimationClock;
  moving: boolean;
}) {
  const { accent, semantic, background } = useTheme();
  const hints = useShowHints();
  const tick = useAnimationTick(moving, clock);
  const header = (
    <Text bold color={accent} wrap="truncate">
      Supergravity · {background}
      {narrow ? "" : " · Preview"}
    </Text>
  );
  const prompt = (
    <Text wrap="truncate">
      <Text color={accent}>❯ </Text>Ask anything{hints ? (narrow ? " · ? help" : "  ·  ? for shortcuts") : ""}
    </Text>
  );
  return (
    <Box flexDirection="column">
      {compact ? (
        header
      ) : (
        <Box borderStyle="round" borderColor={accent} paddingX={1}>
          {header}
        </Box>
      )}
      <Text wrap="truncate">
        <Text color={accent}>┃ </Text>Run the tests
      </Text>
      <Text wrap="truncate">
        <Text color={semantic.statusSuccess}>✓</Text> All tests passed
      </Text>
      <Text wrap="truncate" color={semantic.statusWorking}>
        {moving ? "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[tick % 10] : "•"} Writing summary
      </Text>
      <Box
        borderStyle="round"
        borderColor={accent}
        borderLeft={!compact}
        borderRight={!compact}
        borderBottom={!compact}
        paddingX={compact ? 0 : 1}
      >
        {prompt}
      </Box>
    </Box>
  );
}

export function WelcomeSetup({
  columns,
  rows,
  config,
  modelId,
  detectedBackground,
  firstLaunch,
  notice,
  onFinish,
}: SetupProps) {
  const { colorMode, accent } = useTheme();
  const monochrome = colorMode === "none";
  const forcedMotion = monochrome || !animationsEnabled(process.env, true);
  // A user revisiting setup can preview motion even when their saved
  // preference has stopped the shared clock. Never change that clock here.
  const [clock] = useState(() =>
    config.reducedMotion ? new AnimationClock({ enabled: () => animationsEnabled() }) : sharedAnimationClock,
  );
  const [draft, read, setDraft] = useChunkSafeState({
    theme: config.theme,
    chrome: config.chrome,
    colorblind: config.colorblind,
    reducedMotion: config.reducedMotion === true,
    showHints: config.showHints,
  });
  const [focus, readFocus, setFocus] = useChunkSafeState(0);
  const finished = useRef(false);
  const toggle = (value: boolean) => (value ? "on" : "off");
  const narrow = columns < 72;
  const choices = [
    ["theme", "Theme", monochrome ? "no color" : draft.theme],
    ["chrome", "Chrome", draft.chrome],
    ["colorblind", "Colorblind", monochrome ? "n/a" : toggle(draft.colorblind)],
    [
      "reducedMotion",
      columns < 28 ? "Reduce" : narrow ? "Less motion" : "Reduce motion",
      forcedMotion ? "on (forced)" : toggle(draft.reducedMotion),
    ],
    ["showHints", "Hints", toggle(draft.showHints)],
  ] as const;
  useSafeInput(
    (input, key) => {
      if (finished.current || key.ctrl || key.meta) return;
      if ((key.escape || key.return) && key.eventType !== "repeat") {
        finished.current = true;
        const next = read();
        if (key.escape) onFinish(firstLaunch ? { setupCompleted: true } : undefined);
        else
          onFinish({
            setupCompleted: true,
            chrome: next.chrome,
            showHints: next.showHints,
            ...(!monochrome ? { theme: next.theme, colorblind: next.colorblind } : {}),
            ...(!forcedMotion ? { reducedMotion: next.reducedMotion } : {}),
          });
        return;
      }
      if (key.upArrow || key.downArrow || key.tab) {
        const delta = key.upArrow || (key.tab && key.shift) ? -1 : 1;
        setFocus((readFocus() + delta + choices.length) % choices.length);
      } else if (key.leftArrow || key.rightArrow || input === " ") {
        const current = read();
        switch (choices[readFocus()]![0]) {
          case "theme": {
            if (monochrome) return;
            const index = THEME_CYCLE.indexOf(current.theme) + (key.leftArrow ? -1 : 1);
            setDraft({ ...current, theme: THEME_CYCLE[(index + THEME_CYCLE.length) % THEME_CYCLE.length]! });
            break;
          }
          case "chrome":
            setDraft({ ...current, chrome: current.chrome === "standard" ? "compact" : "standard" });
            break;
          case "colorblind":
            if (!monochrome) setDraft({ ...current, colorblind: !current.colorblind });
            break;
          case "reducedMotion":
            if (!forcedMotion) setDraft({ ...current, reducedMotion: !current.reducedMotion });
            break;
          case "showHints":
            setDraft({ ...current, showHints: !current.showHints });
            break;
        }
      }
    },
    { onPaste: "ignore", allowRepeat: true },
  );

  const height = Math.max(1, rows - (notice ? 1 : 0));
  const sideBySide = columns >= 54;
  const sample = sideBySide ? height >= 14 : columns >= 32 && height >= 19;
  const art = sample && !narrow && !monochrome && columns >= MODEL_ART_BIG_MIN_COLS && height >= 24;
  const showTitle = height >= 8 && columns >= 24;
  const navigation = [
    { keys: KEYS.upDown, action: "move" },
    { keys: KEYS.leftRight, action: columns < 22 ? "edit" : "change" },
  ];
  const finish = [
    { keys: KEYS.enter, action: "save" },
    { keys: KEYS.esc, action: firstLaunch ? "skip" : "cancel" },
  ];
  const splitFinish = columns < 23 && height >= 3;
  const splitNavigation = columns < 48 && height >= (splitFinish ? 4 : 3);
  const keys = 1 + Number(splitNavigation) + Number(splitFinish);
  const visible = Math.max(1, Math.min(choices.length, height - keys - Number(showTitle)));
  const start = Math.max(0, focus - visible + 1);
  const moving = !forcedMotion && !draft.reducedMotion;
  return (
    <Box
      width={columns}
      height={rows}
      flexDirection="column"
      alignItems="center"
      justifyContent="center"
      overflow="hidden"
    >
      <Box flexDirection="column" width={Math.min(narrow ? columns : columns - 4, 86)} flexShrink={0}>
        {art ? (
          <Box justifyContent="center" marginBottom={1}>
            <ModelArt
              modelId={modelId}
              size="big"
              columns={columns}
              mouseEnabled={false}
              clock={clock}
              state={moving ? "working" : "idle"}
            />
          </Box>
        ) : null}
        {showTitle ? (
          <Text bold color={accent} wrap="truncate">
            Welcome to Supergravity
          </Text>
        ) : null}
        <Box flexDirection={sideBySide ? "row" : "column"} marginY={sample ? 1 : 0}>
          <Box
            flexDirection="column"
            width={sideBySide && sample ? (narrow ? 26 : 31) : "100%"}
            justifyContent="center"
          >
            {choices.slice(start, start + visible).map(([field, label, value], index) => {
              const selected = start + index === focus;
              return (
                <Text key={field} bold={selected} color={selected ? accent : undefined} wrap="truncate">
                  {selected ? "❯ " : "  "}
                  {columns >= 30 ? label.padEnd(narrow ? 12 : 15) : label + " "}
                  <Text inverse={selected}>{value}</Text>
                </Text>
              );
            })}
          </Box>
          {sample ? (
            <Box flexDirection="column" flexGrow={1}>
              <ThemeProvider
                modelId={modelId}
                colorMode={colorMode}
                background={draft.theme === "auto" ? detectedBackground : draft.theme}
                colorblind={draft.colorblind}
              >
                <HintPreference value={draft.showHints}>
                  <Sample narrow={narrow} compact={draft.chrome === "compact"} clock={clock} moving={moving} />
                </HintPreference>
              </ThemeProvider>
            </Box>
          ) : null}
        </Box>
        {splitNavigation ? <KeyHints hints={navigation} maxWidth={columns} /> : null}
        {splitFinish ? <KeyHints hints={finish.slice(0, 1)} maxWidth={columns} /> : null}
        {height >= 2 ? (
          <KeyHints
            hints={columns >= 48 ? [...navigation, ...finish] : splitFinish ? finish.slice(1) : finish}
            maxWidth={columns}
          />
        ) : null}
        {notice ? <Text wrap="truncate">{notice}</Text> : null}
      </Box>
    </Box>
  );
}
