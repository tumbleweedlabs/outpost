import QtQuick
import QtQuick.Shapes
import qs.Commons as Commons

// Vector Lucide `hard-drive` bar icon matching Strata's `strata-hard-drive`
// sidebar icon and Folio's Outpost Drive symbolic icon (24x24 viewBox).
Item {
  id: root

  property real iconSize: 16
  property color color: Commons.Color.foreground

  width: iconSize
  height: iconSize
  implicitWidth: iconSize
  implicitHeight: iconSize

  readonly property real s: iconSize / 24.0
  readonly property real strokeWidth: Math.max(1.4, 2.0 * s)
  readonly property real dotSize: Math.max(1.8, 2.2 * s)

  Shape {
    anchors.fill: parent
    preferredRendererType: Shape.CurveRenderer
    antialiasing: true

    // Outer drive shell (`M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z`)
    ShapePath {
      strokeColor: root.color
      strokeWidth: root.strokeWidth
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      joinStyle: ShapePath.RoundJoin
      startX: 5.45 * root.s
      startY: 5.11 * root.s

      PathLine { x: 2.0 * root.s; y: 12.0 * root.s }
      PathLine { x: 2.0 * root.s; y: 18.0 * root.s }
      PathArc {
        x: 4.0 * root.s
        y: 20.0 * root.s
        radiusX: 2.0 * root.s
        radiusY: 2.0 * root.s
        direction: PathArc.Counterclockwise
      }
      PathLine { x: 20.0 * root.s; y: 20.0 * root.s }
      PathArc {
        x: 22.0 * root.s
        y: 18.0 * root.s
        radiusX: 2.0 * root.s
        radiusY: 2.0 * root.s
        direction: PathArc.Counterclockwise
      }
      PathLine { x: 22.0 * root.s; y: 12.0 * root.s }
      PathLine { x: 18.55 * root.s; y: 5.11 * root.s }
      PathArc {
        x: 16.76 * root.s
        y: 4.0 * root.s
        radiusX: 2.0 * root.s
        radiusY: 2.0 * root.s
        direction: PathArc.Counterclockwise
      }
      PathLine { x: 7.24 * root.s; y: 4.0 * root.s }
      PathArc {
        x: 5.45 * root.s
        y: 5.11 * root.s
        radiusX: 2.0 * root.s
        radiusY: 2.0 * root.s
        direction: PathArc.Counterclockwise
      }
    }

    // Horizontal bezel divider (`M2 12h20`)
    ShapePath {
      strokeColor: root.color
      strokeWidth: root.strokeWidth
      fillColor: "transparent"
      capStyle: ShapePath.RoundCap
      startX: 2.0 * root.s
      startY: 12.0 * root.s
      PathLine { x: 22.0 * root.s; y: 12.0 * root.s }
    }
  }

  // Front LED dots at (6, 16) and (10, 16)
  Rectangle {
    x: 6.0 * root.s - root.dotSize / 2
    y: 16.0 * root.s - root.dotSize / 2
    width: root.dotSize
    height: root.dotSize
    radius: width / 2
    color: root.color
  }

  Rectangle {
    x: 10.0 * root.s - root.dotSize / 2
    y: 16.0 * root.s - root.dotSize / 2
    width: root.dotSize
    height: root.dotSize
    radius: width / 2
    color: root.color
  }
}
