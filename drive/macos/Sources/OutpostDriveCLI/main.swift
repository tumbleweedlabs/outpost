import Darwin
import Foundation
import MachO
import OutpostDriveCLICore
import OutpostDriveMacCore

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

func execInPlace(executablePath: String, arguments: [String], guardEnv: String) {
  setenv(guardEnv, "1", 1)
  var cArgs = ([executablePath] + arguments).map { strdup($0) }
  cArgs.append(nil)
  execv(executablePath, &cArgs)
  for ptr in cArgs {
    free(ptr)
  }
  unsetenv(guardEnv)
}

/// If a user or script invokes `Contents/Helpers/outpost-drive.app/Contents/MacOS/outpost-drive`
/// directly for a normal CLI verb (not `__keychain-helper`, `--version`, or `--help`),
/// transparently re-exec `Contents/MacOS/outpost-drive` so `NSFileProviderManager` and
/// restricted `.appex` XPC pass 100%, while Data Protection Keychain operations delegate
/// back into `Contents/Helpers/outpost-drive.app __keychain-helper`.
func delegateFromHelperToMainCLIIfNeeded(arguments: [String], resolvedPath: String?) {
  let guardEnv = "OUTPOST_DRIVE_DELEGATED_MAIN"
  if ProcessInfo.processInfo.environment[guardEnv] == "1" {
    unsetenv(guardEnv)
    return
  }
  guard let resolvedPath,
        let mainCLIURL = OutpostDriveCLIBundlePaths.shouldDelegateFromHelperToMainCLI(
          arguments: arguments,
          currentExecutablePath: resolvedPath
        ) else {
    return
  }
  execInPlace(executablePath: mainCLIURL.path, arguments: arguments, guardEnv: guardEnv)
}

/// Self-reexec bootstrap verified in spike #1346 (`drive/macos/README.md`):
/// when invoked via a `$PATH` symlink to `Outpost Drive.app/Contents/MacOS/outpost-drive`,
/// macOS resolves `Bundle.main.bundleIdentifier` as `nil`, breaking cold
/// `NSFileProviderManager.add(domain)` calls. Re-executing the resolved real path in place
/// restores `Bundle.main` transparently, then unsets the guard variable so child processes
/// do not inherit it.
func reexecIfLaunchedThroughSymlink(arguments: [String], resolvedPath: String?) {
  let guardEnv = "OUTPOST_DRIVE_REEXECED"
  if ProcessInfo.processInfo.environment[guardEnv] == "1" {
    unsetenv(guardEnv)
    return
  }
  guard Bundle.main.bundleIdentifier == nil,
        let resolvedPath,
        FileManager.default.isExecutableFile(atPath: resolvedPath) else {
    return
  }
  execInPlace(executablePath: resolvedPath, arguments: arguments, guardEnv: guardEnv)
}

let cliArguments = Array(CommandLine.arguments.dropFirst())
let currentRealPath = resolveCurrentExecutableRealPath()

delegateFromHelperToMainCLIIfNeeded(arguments: cliArguments, resolvedPath: currentRealPath)
reexecIfLaunchedThroughSymlink(arguments: cliArguments, resolvedPath: currentRealPath)

if cliArguments.first == OutpostDriveCLIBundlePaths.keychainHelperSubcommand {
  let stdinData = FileHandle.standardInput.readDataToEndOfFile()
  let config = OutpostDriveMacConfig.resolve(bundle: .main)
  let (code, stdoutData) = CLIKeychainHelperMode.run(
    stdinData: stdinData,
    pinnedAccessGroup: config.keychainAccessGroup,
    callerValidator: {
      CLIKeychainHelperCallerValidator.isTrustedParentProcess(
        config: config,
        currentExecutablePath: currentRealPath
      )
    }
  )
  FileHandle.standardOutput.write(stdoutData)
  exit(code)
}

let exitCode = OutpostDriveCLIRunner.run(
  arguments: cliArguments,
  bundle: .main,
  currentExecutablePath: currentRealPath
)
exit(exitCode)
