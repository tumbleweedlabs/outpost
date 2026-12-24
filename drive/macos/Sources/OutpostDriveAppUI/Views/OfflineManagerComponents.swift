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
