import OutpostDriveMacCore
import SwiftUI

enum BadgeTone {
  case neutral
  case ok
  case warn
  case err
  case accent
}

struct GraphiteCard<Content: View>: View {
  @Environment(\.colorScheme) private var colorScheme
  let attentionBorder: Bool
  @ViewBuilder let content: () -> Content

  init(attentionBorder: Bool = false, @ViewBuilder content: @escaping () -> Content) {
    self.attentionBorder = attentionBorder
    self.content = content
  }

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    VStack(alignment: .leading, spacing: 10) {
      content()
    }
    .padding(.horizontal, 13)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(palette.bgCanvas.swiftUIColor)
    .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.lg, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: OutpostDriveRadius.lg, style: .continuous)
        .strokeBorder(
          attentionBorder ? palette.statusWarn.swiftUIColor.opacity(0.55) : palette.borderHairline.swiftUIColor,
          lineWidth: attentionBorder ? 1.25 : 1
        )
    )
    .shadow(
      color: colorScheme == .dark ? Color.black.opacity(0.28) : Color.black.opacity(0.045),
      radius: 3,
      x: 0,
      y: 1.5
    )
  }
}

struct GraphiteBanner<Actions: View>: View {
  @Environment(\.colorScheme) private var colorScheme
  let tone: BadgeTone
  let title: String
  let detail: String?
  @ViewBuilder let actions: () -> Actions

  init(
    tone: BadgeTone,
    title: String,
    detail: String? = nil,
    @ViewBuilder actions: @escaping () -> Actions = { EmptyView() }
  ) {
    self.tone = tone
    self.title = title
    self.detail = detail
    self.actions = actions
  }

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    let (bg, border, fg): (Color, Color, Color) = {
      switch tone {
      case .ok:
        return (palette.statusOkSoft.swiftUIColor, palette.statusOk.swiftUIColor.opacity(0.32), palette.statusOk.swiftUIColor)
      case .warn:
        return (palette.statusWarnSoft.swiftUIColor, palette.statusWarn.swiftUIColor.opacity(0.35), palette.statusWarn.swiftUIColor)
      case .err:
        return (palette.statusErrSoft.swiftUIColor, palette.statusErr.swiftUIColor.opacity(0.35), palette.statusErr.swiftUIColor)
      case .accent:
        return (palette.accentSoft.swiftUIColor, palette.selectionBorder.swiftUIColor, palette.accentText.swiftUIColor)
      case .neutral:
        return (palette.bgSubtle.swiftUIColor, palette.borderHairline.swiftUIColor, palette.textPrimary.swiftUIColor)
      }
    }()

    VStack(alignment: .leading, spacing: 7) {
      Text(title)
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(fg)
      if let detail, !detail.isEmpty {
        Text(detail)
          .font(.system(size: 11.5))
          .foregroundStyle(palette.textSecondary.swiftUIColor)
          .fixedSize(horizontal: false, vertical: true)
      }
      actions()
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(bg)
    .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous)
        .strokeBorder(border, lineWidth: 1)
    )
  }
}

struct GraphiteBadge: View {
  @Environment(\.colorScheme) private var colorScheme
  let text: String
  let tone: BadgeTone

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    let (bg, fg): (Color, Color) = {
      switch tone {
      case .ok:
        return (palette.statusOkSoft.swiftUIColor, palette.statusOk.swiftUIColor)
      case .warn:
        return (palette.statusWarnSoft.swiftUIColor, palette.statusWarn.swiftUIColor)
      case .err:
        return (palette.statusErrSoft.swiftUIColor, palette.statusErr.swiftUIColor)
      case .accent:
        return (palette.accentSoft.swiftUIColor, palette.accentText.swiftUIColor)
      case .neutral:
        return (palette.badgeBg.swiftUIColor, palette.badgeText.swiftUIColor)
      }
    }()

    Text(text)
      .font(.system(size: 11, weight: .semibold))
      .monospacedDigit()
      .foregroundStyle(fg)
      .padding(.horizontal, 8)
      .padding(.vertical, 2.5)
      .background(bg)
      .clipShape(Capsule())
  }
}

enum GraphiteButtonVariant {
  case primary
  case secondary
  case ghost
  case danger
  case dangerGhost
}

struct GraphiteButtonStyle: ButtonStyle {
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.isEnabled) private var isEnabled
  let variant: GraphiteButtonVariant
  let compact: Bool
  let fullWidth: Bool

  init(_ variant: GraphiteButtonVariant, compact: Bool = false, fullWidth: Bool = false) {
    self.variant = variant
    self.compact = compact
    self.fullWidth = fullWidth
  }

  func makeBody(configuration: Configuration) -> some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    let (bg, fg, border): (Color, Color, Color) = {
      switch variant {
      case .primary:
        let base = configuration.isPressed ? palette.accentHover.swiftUIColor : palette.accent.swiftUIColor
        return (base, palette.accentFg.swiftUIColor, .clear)
      case .secondary:
        let base = configuration.isPressed ? palette.bgActive.swiftUIColor : palette.bgElevated.swiftUIColor
        return (base, palette.textPrimary.swiftUIColor, palette.borderStrong.swiftUIColor)
      case .ghost:
        let base = configuration.isPressed ? palette.bgActive.swiftUIColor : .clear
        return (base, palette.textSecondary.swiftUIColor, .clear)
      case .danger:
        let dangerBg = colorScheme == .dark
          ? Color(.sRGB, red: 0.78, green: 0.16, blue: 0.16, opacity: 1.0)
          : palette.statusErr.swiftUIColor
        let base = configuration.isPressed ? dangerBg.opacity(0.85) : dangerBg
        return (base, Color.white, .clear)
      case .dangerGhost:
        let base = configuration.isPressed ? palette.statusErrSoft.swiftUIColor : .clear
        return (base, palette.statusErr.swiftUIColor, .clear)
      }
    }()

    configuration.label
      .font(.system(size: compact ? 11.5 : 12, weight: .medium))
      .foregroundStyle(fg)
      .frame(maxWidth: fullWidth ? .infinity : nil)
      .padding(.horizontal, compact ? 9 : 11)
      .padding(.vertical, compact ? 4.5 : 6)
      .background(bg)
      .clipShape(RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: OutpostDriveRadius.md, style: .continuous)
          .strokeBorder(border, lineWidth: border == .clear ? 0 : 1)
      )
      .opacity(isEnabled ? 1.0 : 0.45)
  }
}

struct GraphiteSectionHeading: View {
  @Environment(\.colorScheme) private var colorScheme
  let title: String

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    Text(title)
      .font(.system(size: 12.5, weight: .semibold))
      .foregroundStyle(palette.textPrimary.swiftUIColor)
  }
}

struct GraphiteDetailRow: View {
  @Environment(\.colorScheme) private var colorScheme
  let label: String
  let value: String
  let valueColor: Color?
  let boldValue: Bool
  let monospaced: Bool
  let allowsWrap: Bool

  init(
    label: String,
    value: String,
    valueColor: Color? = nil,
    boldValue: Bool = false,
    monospaced: Bool = false,
    allowsWrap: Bool = false
  ) {
    self.label = label
    self.value = value
    self.valueColor = valueColor
    self.boldValue = boldValue
    self.monospaced = monospaced
    self.allowsWrap = allowsWrap
  }

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    HStack(alignment: .firstTextBaseline, spacing: 12) {
      Text(label)
        .font(.system(size: 12))
        .foregroundStyle(palette.textSecondary.swiftUIColor)
        .fixedSize(horizontal: true, vertical: false)
      Spacer(minLength: 8)
      Text(value)
        .font(
          monospaced
            ? .system(size: 12, weight: boldValue ? .semibold : .regular, design: .monospaced)
            : .system(size: 12, weight: boldValue ? .semibold : .regular)
        )
        .monospacedDigit()
        .foregroundStyle(valueColor ?? palette.textPrimary.swiftUIColor)
        .lineLimit(allowsWrap ? 2 : 1)
        .truncationMode(.middle)
        .multilineTextAlignment(.trailing)
        .textSelection(.enabled)
        .help(value)
    }
    .frame(maxWidth: .infinity)
  }
}

/// Theme-aware Outpost watchtower brand mark matching `web/public/favicon.svg` and
/// Linux `drive/linux/omarchy-plugin/OutpostIcon.qml` (32x32 coordinate system).
struct OutpostWatchtowerLogo: View {
  @Environment(\.colorScheme) private var colorScheme
  let iconState: MenuBarIconState
  let size: CGFloat

  init(iconState: MenuBarIconState, size: CGFloat = 34) {
    self.iconState = iconState
    self.size = size
  }

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    let inkColor = palette.textPrimary.swiftUIColor
    let beaconColor: Color = {
      switch iconState {
      case .conflict, .locked:
        return palette.statusErr.swiftUIColor
      case .paused, .offline, .signedOut:
        return palette.textMuted.swiftUIColor
      case .synced, .syncing:
        return palette.accent.swiftUIColor
      }
    }()
    let isDimmed = (iconState == .paused || iconState == .offline || iconState == .signedOut)

    Canvas { context, canvasSize in
      let s = min(canvasSize.width, canvasSize.height) / 32.0
      let ox = (canvasSize.width - 32.0 * s) / 2.0
      let oy = (canvasSize.height - 32.0 * s) / 2.0
      func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
        CGPoint(x: ox + x * s, y: oy + y * s)
      }
      func fillPoly(_ points: [(CGFloat, CGFloat)], color: Color) {
        var path = Path()
        guard let first = points.first else { return }
        path.move(to: pt(first.0, first.1))
        for p in points.dropFirst() {
          path.addLine(to: pt(p.0, p.1))
        }
        path.closeSubpath()
        context.fill(path, with: .color(color))
      }
      func strokeLine(_ a: (CGFloat, CGFloat), _ b: (CGFloat, CGFloat)) {
        var path = Path()
        path.move(to: pt(a.0, a.1))
        path.addLine(to: pt(b.0, b.1))
        context.stroke(
          path,
          with: .color(inkColor),
          style: StrokeStyle(lineWidth: max(1.0, 1.05 * s), lineCap: .butt)
        )
      }

      // Roof pinnacle
      fillPoly([(15.15, 1.5), (16.85, 1.5), (16.85, 3.4), (15.15, 3.4)], color: inkColor)
      // Sloped watchtower roof
      fillPoly([(16.0, 2.9), (7.2, 6.8), (7.2, 8.2), (24.8, 8.2), (24.8, 6.8)], color: inkColor)
      // Left & right cab pillars
      fillPoly([(9.0, 8.0), (11.0, 8.0), (11.0, 13.4), (9.0, 13.4)], color: inkColor)
      fillPoly([(21.0, 8.0), (23.0, 8.0), (23.0, 13.4), (21.0, 13.4)], color: inkColor)
      // Center beacon window
      fillPoly([(13.9, 9.6), (18.1, 9.6), (18.1, 13.5), (13.9, 13.5)], color: beaconColor)
      // Observation deck platform
      fillPoly([(7.0, 13.3), (25.0, 13.3), (25.0, 15.9), (7.0, 15.9)], color: inkColor)
      // Left & right tapered legs
      fillPoly([(10.2, 15.9), (12.4, 15.9), (8.7, 30.5), (6.4, 30.5)], color: inkColor)
      fillPoly([(19.6, 15.9), (21.8, 15.9), (25.6, 30.5), (23.3, 30.5)], color: inkColor)
      // Cross-bracing truss struts
      strokeLine((11.2, 16.5), (22.4, 22.8))
      strokeLine((20.8, 16.5), (9.6, 22.8))
      strokeLine((9.6, 22.8), (24.0, 29.2))
      strokeLine((22.4, 22.8), (8.0, 29.2))
    }
    .frame(width: size, height: size)
    .opacity(isDimmed ? 0.65 : 1.0)
    .accessibilityHidden(true)
  }
}

struct GraphiteKeyValueCell: View {
  @Environment(\.colorScheme) private var colorScheme
  let label: String
  let value: String
  let valueColor: Color?
  let monospaced: Bool

  init(label: String, value: String, valueColor: Color? = nil, monospaced: Bool = false) {
    self.label = label
    self.value = value
    self.valueColor = valueColor
    self.monospaced = monospaced
  }

  var body: some View {
    let palette = OutpostGraphitePalette.forColorScheme(colorScheme)
    VStack(alignment: .leading, spacing: 2) {
      Text(label)
        .font(.system(size: 11))
        .foregroundStyle(palette.textMuted.swiftUIColor)
      Text(value)
        .font(monospaced ? .system(size: 12, weight: .medium, design: .monospaced) : .system(size: 12, weight: .medium))
        .monospacedDigit()
        .foregroundStyle(valueColor ?? palette.textPrimary.swiftUIColor)
        .lineLimit(1)
        .truncationMode(.middle)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}
