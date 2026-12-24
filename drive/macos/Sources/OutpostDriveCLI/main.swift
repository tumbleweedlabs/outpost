import Darwin
import Foundation
import MachO
import OutpostDriveCLICore

/// Resolves the running executable's real path without ever resolving a bare
/// `$PATH` argv[0] name against the current working directory.
func resolveCurrentExecutableRealPath() -> String? {
  if let bundleExecURL = Bundle.main.executableURL {
    let resolved = bundleExecURL.resolvingSymlinksInPath().path
    if !resolved.isEmpty {
      return resolved
    }
  }

  var size: UInt32 = 0
  _ = _NSGetExecutablePath(nil, &size)
  guard size > 0 else { return nil }
  var buffer = [CChar](repeating: 0, count: Int(size))
  guard _NSGetExecutablePath(&buffer, &size) == 0 else { return nil }

  var realBuf = [CChar](repeating: 0, count: Int(PATH_MAX))
  guard realpath(buffer, &realBuf) != nil else { return nil }
  return String(cString: realBuf)
}

/// Self-reexec bootstrap verified in spike #1346 (`drive/macos/README.md`):
/// when invoked via a `$PATH` symlink to `Outpost Drive.app/Contents/MacOS/outpost-drive`,
/// macOS resolves `Bundle.main.bundleIdentifier` as `nil`, breaking cold
/// `NSFileProviderManager.add(domain)` calls. Re-executing the resolved real path in place
/// restores `Bundle.main` transparently, then unsets the guard variable so child processes
/// do not inherit it.
func reexecIfLaunchedThroughSymlink() {
  let guardEnv = "OUTPOST_DRIVE_REEXECED"
  if ProcessInfo.processInfo.environment[guardEnv] == "1" {
    unsetenv(guardEnv)
    return
  }
  guard Bundle.main.bundleIdentifier == nil,
        let resolvedPath = resolveCurrentExecutableRealPath(),
        FileManager.default.isExecutableFile(atPath: resolvedPath) else {
    return
  }
  setenv(guardEnv, "1", 1)
  var cArgs = ([resolvedPath] + Array(CommandLine.arguments.dropFirst())).map { strdup($0) }
  cArgs.append(nil)
  execv(resolvedPath, &cArgs)
  for ptr in cArgs {
    free(ptr)
  }
  unsetenv(guardEnv)
}

reexecIfLaunchedThroughSymlink()
let exitCode = OutpostDriveCLIRunner.run(arguments: Array(CommandLine.arguments.dropFirst()))
exit(exitCode)
