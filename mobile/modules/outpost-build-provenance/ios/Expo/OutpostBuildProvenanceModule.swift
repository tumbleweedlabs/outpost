import ExpoModulesCore
import Foundation

#if canImport(OutpostBuildProvenanceCore)
import OutpostBuildProvenanceCore
#endif

public final class OutpostBuildProvenanceModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OutpostBuildProvenance")

    Function("getNativeBuildProvenance") { () -> [String: Any?] in
      OutpostBuildProvenanceCore.readFromBundle(.main).toDictionary()
    }
  }
}
