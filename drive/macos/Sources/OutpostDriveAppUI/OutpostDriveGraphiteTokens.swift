import AppKit
import SwiftUI

/// Pure RGBA token representation matching `packages/design-tokens/src/generated.ts`
/// and `drive/tray/ui/tokens.css` (Outpost Graphite Light & Dark palette).
public struct OutpostGraphiteRGBA: Equatable, Hashable, Sendable {
  public let red: UInt8
  public let green: UInt8
  public let blue: UInt8
  public let alpha: Double

  public init(red: UInt8, green: UInt8, blue: UInt8, alpha: Double = 1.0) {
    self.red = red
    self.green = green
    self.blue = blue
    self.alpha = min(1.0, max(0.0, alpha))
  }

  public init(hex: UInt32, alpha: Double = 1.0) {
    self.init(
      red: UInt8((hex >> 16) & 0xFF),
      green: UInt8((hex >> 8) & 0xFF),
      blue: UInt8(hex & 0xFF),
      alpha: alpha
    )
  }

  public var hexString: String {
    String(format: "#%02x%02x%02x", red, green, blue)
  }

  public var swiftUIColor: Color {
    Color(
      .sRGB,
      red: Double(red) / 255.0,
      green: Double(green) / 255.0,
      blue: Double(blue) / 255.0,
      opacity: alpha
    )
  }

  public var nsColor: NSColor {
    NSColor(
      srgbRed: CGFloat(red) / 255.0,
      green: CGFloat(green) / 255.0,
      blue: CGFloat(blue) / 255.0,
      alpha: CGFloat(alpha)
    )
  }
}

/// Complete Outpost Graphite color token set for either Light or Dark mode.
public struct OutpostGraphitePalette: Equatable, Sendable {
  public let bgChrome: OutpostGraphiteRGBA
  public let bgRail: OutpostGraphiteRGBA
  public let bgSidebar: OutpostGraphiteRGBA
  public let bgCanvas: OutpostGraphiteRGBA
  public let bgElevated: OutpostGraphiteRGBA
  public let bgSubtle: OutpostGraphiteRGBA
  public let bgHover: OutpostGraphiteRGBA
  public let bgActive: OutpostGraphiteRGBA
  public let bgCode: OutpostGraphiteRGBA
  public let borderHairline: OutpostGraphiteRGBA
  public let borderStrong: OutpostGraphiteRGBA
  public let textPrimary: OutpostGraphiteRGBA
  public let textSecondary: OutpostGraphiteRGBA
  public let textMuted: OutpostGraphiteRGBA
  public let accent: OutpostGraphiteRGBA
  public let accentHover: OutpostGraphiteRGBA
  public let accentSoft: OutpostGraphiteRGBA
  public let accentText: OutpostGraphiteRGBA
  public let accentFg: OutpostGraphiteRGBA
  public let selectionBg: OutpostGraphiteRGBA
  public let selectionBorder: OutpostGraphiteRGBA
  public let badgeBg: OutpostGraphiteRGBA
  public let badgeText: OutpostGraphiteRGBA
  public let statusOk: OutpostGraphiteRGBA
  public let statusWarn: OutpostGraphiteRGBA
  public let statusErr: OutpostGraphiteRGBA
  public let statusOkSoft: OutpostGraphiteRGBA
  public let statusWarnSoft: OutpostGraphiteRGBA
  public let statusErrSoft: OutpostGraphiteRGBA

  /// Exact Outpost Graphite Light palette (`packages/design-tokens/src/generated.ts`).
  public static let light = OutpostGraphitePalette(
    bgChrome: OutpostGraphiteRGBA(hex: 0xF1F2F4),
    bgRail: OutpostGraphiteRGBA(hex: 0xF1F2F4),
    bgSidebar: OutpostGraphiteRGBA(hex: 0xF5F6F8),
    bgCanvas: OutpostGraphiteRGBA(hex: 0xFFFFFF),
    bgElevated: OutpostGraphiteRGBA(hex: 0xFFFFFF),
    bgSubtle: OutpostGraphiteRGBA(hex: 0xF5F6F8),
    bgHover: OutpostGraphiteRGBA(red: 15, green: 23, blue: 42, alpha: 0.045),
    bgActive: OutpostGraphiteRGBA(red: 15, green: 23, blue: 42, alpha: 0.08),
    bgCode: OutpostGraphiteRGBA(hex: 0xF6F7F9),
    borderHairline: OutpostGraphiteRGBA(red: 15, green: 23, blue: 42, alpha: 0.085),
    borderStrong: OutpostGraphiteRGBA(red: 15, green: 23, blue: 42, alpha: 0.16),
    textPrimary: OutpostGraphiteRGBA(hex: 0x111318),
    textSecondary: OutpostGraphiteRGBA(hex: 0x4B5162),
    textMuted: OutpostGraphiteRGBA(hex: 0x5D6270),
    accent: OutpostGraphiteRGBA(hex: 0x2563EB),
    accentHover: OutpostGraphiteRGBA(hex: 0x1D4ED8),
    accentSoft: OutpostGraphiteRGBA(red: 37, green: 99, blue: 235, alpha: 0.10),
    accentText: OutpostGraphiteRGBA(hex: 0x1D4ED8),
    accentFg: OutpostGraphiteRGBA(hex: 0xFFFFFF),
    selectionBg: OutpostGraphiteRGBA(red: 37, green: 99, blue: 235, alpha: 0.075),
    selectionBorder: OutpostGraphiteRGBA(red: 37, green: 99, blue: 235, alpha: 0.24),
    badgeBg: OutpostGraphiteRGBA(red: 15, green: 23, blue: 42, alpha: 0.075),
    badgeText: OutpostGraphiteRGBA(hex: 0x323746),
    statusOk: OutpostGraphiteRGBA(hex: 0x0F7234),
    statusWarn: OutpostGraphiteRGBA(hex: 0x965204),
    statusErr: OutpostGraphiteRGBA(hex: 0xBF2121),
    statusOkSoft: OutpostGraphiteRGBA(red: 15, green: 114, blue: 52, alpha: 0.10),
    statusWarnSoft: OutpostGraphiteRGBA(red: 150, green: 82, blue: 4, alpha: 0.12),
    statusErrSoft: OutpostGraphiteRGBA(red: 191, green: 33, blue: 33, alpha: 0.10)
  )

  /// Exact Outpost Graphite Dark palette (`packages/design-tokens/src/generated.ts`).
  public static let dark = OutpostGraphitePalette(
    bgChrome: OutpostGraphiteRGBA(hex: 0x0B0C0F),
    bgRail: OutpostGraphiteRGBA(hex: 0x0B0C0F),
    bgSidebar: OutpostGraphiteRGBA(hex: 0x101217),
    bgCanvas: OutpostGraphiteRGBA(hex: 0x14161B),
    bgElevated: OutpostGraphiteRGBA(hex: 0x1A1D24),
    bgSubtle: OutpostGraphiteRGBA(hex: 0x1C1F27),
    bgHover: OutpostGraphiteRGBA(red: 255, green: 255, blue: 255, alpha: 0.05),
    bgActive: OutpostGraphiteRGBA(red: 255, green: 255, blue: 255, alpha: 0.095),
    bgCode: OutpostGraphiteRGBA(hex: 0x0F1116),
    borderHairline: OutpostGraphiteRGBA(red: 255, green: 255, blue: 255, alpha: 0.075),
    borderStrong: OutpostGraphiteRGBA(red: 255, green: 255, blue: 255, alpha: 0.14),
    textPrimary: OutpostGraphiteRGBA(hex: 0xF1F3F7),
    textSecondary: OutpostGraphiteRGBA(hex: 0xA2A8B8),
    textMuted: OutpostGraphiteRGBA(hex: 0x9A9EAB),
    accent: OutpostGraphiteRGBA(hex: 0x3B82F6),
    accentHover: OutpostGraphiteRGBA(hex: 0x60A5FA),
    accentSoft: OutpostGraphiteRGBA(red: 59, green: 130, blue: 246, alpha: 0.15),
    accentText: OutpostGraphiteRGBA(hex: 0x60A5FA),
    accentFg: OutpostGraphiteRGBA(hex: 0x000000),
    selectionBg: OutpostGraphiteRGBA(red: 59, green: 130, blue: 246, alpha: 0.12),
    selectionBorder: OutpostGraphiteRGBA(red: 59, green: 130, blue: 246, alpha: 0.30),
    badgeBg: OutpostGraphiteRGBA(red: 255, green: 255, blue: 255, alpha: 0.085),
    badgeText: OutpostGraphiteRGBA(hex: 0xD5D9E4),
    statusOk: OutpostGraphiteRGBA(hex: 0x22C55E),
    statusWarn: OutpostGraphiteRGBA(hex: 0xF59E0B),
    statusErr: OutpostGraphiteRGBA(hex: 0xF37878),
    statusOkSoft: OutpostGraphiteRGBA(red: 34, green: 197, blue: 94, alpha: 0.14),
    statusWarnSoft: OutpostGraphiteRGBA(red: 245, green: 158, blue: 11, alpha: 0.16),
    statusErrSoft: OutpostGraphiteRGBA(red: 243, green: 120, blue: 120, alpha: 0.14)
  )

  public static func forColorScheme(_ colorScheme: ColorScheme) -> OutpostGraphitePalette {
    colorScheme == .dark ? .dark : .light
  }
}

public enum OutpostDriveRadius {
  public static let sm: CGFloat = 4
  public static let md: CGFloat = 6
  public static let lg: CGFloat = 10
}
