import { useEffect, useRef } from "react";
import { Appearance, useColorScheme } from "react-native";
import type { AppearanceChoice } from "../platform/settings";

// Colour tokens copied from apps/web/src/styles.css (the apps share no code outside packages/*).
const LIGHT = {
  bg: "#eef2f0",
  surface: "#ffffff",
  surface2: "#e4eae7",
  ink: "#15221e",
  ink2: "#4b5c56",
  line: "#cdd7d3",
  accent: "#1f5c52",
  accentInk: "#ffffff",
  accentSoft: "#d6e8e2",
  warn: "#7a4f00",
  warnSoft: "#fbedd0",
  danger: "#a3322b",
  dangerSoft: "#f8dedb",
  focus: "#2e7bd6",
};

const DARK: Theme = {
  bg: "#0e1513",
  surface: "#151f1c",
  surface2: "#1d2a26",
  ink: "#e3ece8",
  ink2: "#9cb0a9",
  line: "#2b3a35",
  accent: "#7cc4b1",
  accentInk: "#0e1513",
  accentSoft: "#1f3a33",
  warn: "#f0c46b",
  warnSoft: "#3a2f17",
  danger: "#f08a80",
  dangerSoft: "#3d201d",
  focus: "#7db6ff",
};

export type Theme = typeof LIGHT;

/** Radii and type sizes of the web app (--r-small, --r, --step-*), in dp. */
export const SIZES = { rSmall: 6, r: 10, rLarge: 16, text: 15, small: 13, h1: 22, h2: 18 } as const;

/** Puts the chosen appearance on the whole app, dialogs included (the keyboard keeps its own); `useTheme` follows it. */
export function useAppearance(choice: AppearanceChoice): void {
  const applied = useRef<AppearanceChoice>("system");
  useEffect(() => {
    if (applied.current === choice) return;
    applied.current = choice;
    Appearance.setColorScheme(choice === "system" ? "auto" : choice);
  }, [choice]);
}

export function useTheme(): Theme {
  return useColorScheme() === "dark" ? DARK : LIGHT;
}
