import type { ReactNode } from "react";
import { View, type ViewStyle } from "react-native";

/** Line icons drawn with views (the app ships no icon font or svg library). Decoration: the button around one has the label. */
type IconProps = { color: string };

const SIZE = 24;

function Box({ children }: { children: ReactNode }) {
  return (
    <View aria-hidden importantForAccessibility="no-hide-descendants" pointerEvents="none" style={{ width: SIZE, height: SIZE }}>
      {children}
    </View>
  );
}

/** A round-ended line of `length` centred on (x, y), turned by `angle` degrees. */
function Line({ x, y, length, angle = 0, color }: { x: number; y: number; length: number; angle?: number; color: string }) {
  return (
    <View
      style={{ position: "absolute", left: x - length / 2, top: y - 1, width: length, height: 2, borderRadius: 1, backgroundColor: color, transform: [{ rotate: `${angle}deg` }] }}
    />
  );
}

const outline = (color: string, at: ViewStyle): ViewStyle => ({ position: "absolute", borderWidth: 2, borderColor: color, ...at });

export function SearchIcon({ color }: IconProps) {
  return (
    <Box>
      <View style={outline(color, { left: 3, top: 3, width: 15, height: 15, borderRadius: 8 })} />
      <Line x={18.5} y={18.5} length={7} angle={45} color={color} />
    </Box>
  );
}

export function PlusIcon({ color }: IconProps) {
  return (
    <Box>
      <Line x={12} y={12} length={16} color={color} />
      <Line x={12} y={12} length={16} angle={90} color={color} />
    </Box>
  );
}

export function CloseIcon({ color }: IconProps) {
  return (
    <Box>
      <Line x={12} y={12} length={17} angle={45} color={color} />
      <Line x={12} y={12} length={17} angle={-45} color={color} />
    </Box>
  );
}

export function BackIcon({ color }: IconProps) {
  return (
    <Box>
      <Line x={12} y={12} length={15} color={color} />
      <Line x={8} y={9} length={9} angle={-45} color={color} />
      <Line x={8} y={15} length={9} angle={45} color={color} />
    </Box>
  );
}

export function ChevronDownIcon({ color }: IconProps) {
  return (
    <Box>
      <Line x={9.3} y={12} length={9} angle={45} color={color} />
      <Line x={14.7} y={12} length={9} angle={-45} color={color} />
    </Box>
  );
}

export function CheckIcon({ color }: IconProps) {
  return (
    <Box>
      <Line x={7.5} y={14.5} length={7} angle={45} color={color} />
      <Line x={14} y={12} length={13} angle={-48} color={color} />
    </Box>
  );
}

export function FolderIcon({ color }: IconProps) {
  return (
    <Box>
      <View style={outline(color, { left: 3, top: 4, width: 9, height: 6, borderBottomWidth: 0, borderTopLeftRadius: 2, borderTopRightRadius: 2 })} />
      <View style={outline(color, { left: 3, top: 7, width: 18, height: 13, borderRadius: 2 })} />
    </Box>
  );
}

/** Two sliders: settings. */
export function SettingsIcon({ color }: IconProps) {
  return (
    <Box>
      <Line x={8} y={7} length={9} color={color} />
      <View style={outline(color, { left: 12, top: 4, width: 6, height: 6, borderRadius: 3 })} />
      <Line x={19.5} y={7} length={3} color={color} />
      <Line x={4.5} y={17} length={3} color={color} />
      <View style={outline(color, { left: 6, top: 14, width: 6, height: 6, borderRadius: 3 })} />
      <Line x={16} y={17} length={9} color={color} />
    </Box>
  );
}
