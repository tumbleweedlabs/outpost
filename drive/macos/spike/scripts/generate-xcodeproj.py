#!/usr/bin/env python3
"""
Generates a minimal Xcode project (into build/OutpostDriveSpike.xcodeproj) with
automatic signing enabled for Team 89YC3TME7T so `xcodebuild -allowProvisioningUpdates`
can test automatic macOS Development provisioning profile creation for:
  1. OutpostDriveSpike.app (App Sandbox + Hardened Runtime + App Group + Keychain)
  2. OutpostDriveSpikeFileProvider.appex (com.apple.fileprovider-nonui)
  3. outpost-drive.app (nested CLI helper with prefixed bundle ID + Keychain)
and optionally test whether `com.apple.developer.fileprovider.testing-mode` is granted.
"""

import argparse
import os
from pathlib import Path


def render_entitlements(template: Path, dest: Path, team_id: str, bundle_id: str) -> None:
    text = template.read_text(encoding="utf-8")
    text = text.replace("__TEAM_ID__", team_id).replace("__APP_BUNDLE_ID__", bundle_id)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(text, encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--team-id", default=os.environ.get("OUTPOST_SPIKE_TEAM_ID", "89YC3TME7T"))
    parser.add_argument("--bundle-id", default=os.environ.get("OUTPOST_SPIKE_APP_BUNDLE_ID", "com.tumbleweedlabs.outpost.drive.spike"))
    parser.add_argument("--testing-mode", action="store_true")
    parser.add_argument("--out-dir", default=None)
    args = parser.parse_args()

    spike_dir = Path(__file__).resolve().parent.parent
    out_dir = Path(args.out_dir).resolve() if args.out_dir else spike_dir / "build" / "xcode"
    proj_dir = out_dir / "OutpostDriveSpike.xcodeproj"
    proj_dir.mkdir(parents=True, exist_ok=True)

    # Render concrete Info.plists and Entitlements (using $(AppIdentifierPrefix) / $(TeamIdentifierPrefix) for Xcode)
    res_out = out_dir / "GeneratedResources"
    render_entitlements(spike_dir / "Resources/App-Info.plist", res_out / "App-Info.plist", args.team_id, args.bundle_id)
    render_entitlements(spike_dir / "Resources/Extension-Info.plist", res_out / "Extension-Info.plist", args.team_id, args.bundle_id)
    render_entitlements(spike_dir / "Resources/CLI-Info.plist", res_out / "CLI-Info.plist", args.team_id, args.bundle_id)

    # For Xcode automatic signing, Xcode injects application-identifier & team-identifier automatically,
    # while entitlements files declare sandbox, network, app-groups, keychain-access-groups, and optional testing-mode.
    app_ent = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>com.apple.security.app-sandbox</key>
    <true/>
    <key>com.apple.security.network.client</key>
    <true/>
    <key>com.apple.security.network.server</key>
    <true/>
    <key>com.apple.security.files.user-selected.read-write</key>
    <true/>
    <key>com.apple.security.application-groups</key>
    <array>
        <string>$(TeamIdentifierPrefix){args.bundle_id}</string>
    </array>
    <key>keychain-access-groups</key>
    <array>
        <string>$(AppIdentifierPrefix){args.bundle_id}</string>
    </array>
{"    <key>com.apple.developer.fileprovider.testing-mode</key>\n    <true/>\n" if args.testing_mode else ""}</dict>
</plist>
"""
    ext_ent = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>com.apple.security.app-sandbox</key>
    <true/>
    <key>com.apple.security.network.client</key>
    <true/>
    <key>com.apple.security.application-groups</key>
    <array>
        <string>$(TeamIdentifierPrefix){args.bundle_id}</string>
    </array>
    <key>keychain-access-groups</key>
    <array>
        <string>$(AppIdentifierPrefix){args.bundle_id}</string>
    </array>
</dict>
</plist>
"""
    cli_ent = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>com.apple.security.application-groups</key>
    <array>
        <string>$(TeamIdentifierPrefix){args.bundle_id}</string>
    </array>
    <key>keychain-access-groups</key>
    <array>
        <string>$(AppIdentifierPrefix){args.bundle_id}</string>
    </array>
</dict>
</plist>
"""
    (res_out / "App.entitlements").write_text(app_ent, encoding="utf-8")
    (res_out / "Extension.entitlements").write_text(ext_ent, encoding="utf-8")
    (res_out / "CLI.entitlements").write_text(cli_ent, encoding="utf-8")

    core_files = sorted((spike_dir / "Sources/SpikeCore").glob("*.swift"))

    # Deterministic 24-hex PBX IDs
    counter = [0x100000000000000000000000]

    def uid() -> str:
        counter[0] += 1
        return f"{counter[0]:024X}"

    file_refs = []
    app_build_files = []
    ext_build_files = []
    cli_build_files = []
    group_children = []

    def add_source(path: Path, targets: list[str]) -> None:
        ref_id = uid()
        file_refs.append(
            f'\t\t{ref_id} /* {path.name} */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = "{path}"; sourceTree = "<absolute>"; }};'
        )
        group_children.append(f"\t\t\t\t{ref_id} /* {path.name} */,")
        for t in targets:
            bf_id = uid()
            entry = f"\t\t{bf_id} /* {path.name} in Sources */ = {{isa = PBXBuildFile; fileRef = {ref_id} /* {path.name} */; }};"
            if t == "app":
                app_build_files.append((bf_id, path.name, entry))
            elif t == "ext":
                ext_build_files.append((bf_id, path.name, entry))
            elif t == "cli":
                cli_build_files.append((bf_id, path.name, entry))

    # Note: In Xcode single-module targets we compile SpikeCore sources directly into each target
    # using a thin shim or by stripping `import SpikeCore`? No — better: add a static library target SpikeCore!
    core_build_files = []
    for cf in core_files:
        ref_id = uid()
        bf_id = uid()
        file_refs.append(
            f'\t\t{ref_id} /* {cf.name} */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = "{cf}"; sourceTree = "<absolute>"; }};'
        )
        group_children.append(f"\t\t\t\t{ref_id} /* {cf.name} */,")
        core_build_files.append((bf_id, cf.name, f"\t\t{bf_id} /* {cf.name} in Sources */ = {{isa = PBXBuildFile; fileRef = {ref_id} /* {cf.name} */; }};"))

    add_source(spike_dir / "Sources/SpikeApp/main.swift", ["app"])
    add_source(spike_dir / "Sources/SpikeFileProvider/SpikeFileProviderExtension.swift", ["ext"])
    add_source(spike_dir / "Sources/SpikeCLI/main.swift", ["cli"])

    # Product references
    core_prod = uid()
    app_prod = uid()
    ext_prod = uid()
    cli_prod = uid()
    file_refs.extend([
        f'\t\t{core_prod} /* libSpikeCore.a */ = {{isa = PBXFileReference; explicitFileType = archive.ar; includeInIndex = 0; path = libSpikeCore.a; sourceTree = BUILT_PRODUCTS_DIR; }};',
        f'\t\t{app_prod} /* OutpostDriveSpike.app */ = {{isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = OutpostDriveSpike.app; sourceTree = BUILT_PRODUCTS_DIR; }};',
        f'\t\t{ext_prod} /* OutpostDriveSpikeFileProvider.appex */ = {{isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; includeInIndex = 0; path = OutpostDriveSpikeFileProvider.appex; sourceTree = BUILT_PRODUCTS_DIR; }};',
        f'\t\t{cli_prod} /* outpost-drive.app */ = {{isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = "outpost-drive.app"; sourceTree = BUILT_PRODUCTS_DIR; }};',
    ])

    # Link libSpikeCore into app, ext, cli; embed ext & cli into app
    bf_core_app = uid()
    bf_core_ext = uid()
    bf_core_cli = uid()
    bf_embed_ext = uid()
    bf_embed_cli = uid()

    all_build_files = (
        [e for _, _, e in core_build_files]
        + [e for _, _, e in app_build_files]
        + [e for _, _, e in ext_build_files]
        + [e for _, _, e in cli_build_files]
        + [
            f"\t\t{bf_core_app} /* libSpikeCore.a in Frameworks */ = {{isa = PBXBuildFile; fileRef = {core_prod}; }};",
            f"\t\t{bf_core_ext} /* libSpikeCore.a in Frameworks */ = {{isa = PBXBuildFile; fileRef = {core_prod}; }};",
            f"\t\t{bf_core_cli} /* libSpikeCore.a in Frameworks */ = {{isa = PBXBuildFile; fileRef = {core_prod}; }};",
            f"\t\t{bf_embed_ext} /* OutpostDriveSpikeFileProvider.appex in Embed PlugIns */ = {{isa = PBXBuildFile; fileRef = {ext_prod}; settings = {{ATTRIBUTES = (RemoveHeadersOnCopy, ); }}; }};",
            f"\t\t{bf_embed_cli} /* outpost-drive.app in Embed Helpers */ = {{isa = PBXBuildFile; fileRef = {cli_prod}; settings = {{ATTRIBUTES = (RemoveHeadersOnCopy, ); }}; }};",
        ]
    )

    # Targets, phases, dependencies, configs
    root_group = uid()
    sources_group = uid()
    products_group = uid()
    proj_id = uid()

    core_target, app_target, ext_target, cli_target = uid(), uid(), uid(), uid()
    core_src_phase, app_src_phase, ext_src_phase, cli_src_phase = uid(), uid(), uid(), uid()
    app_fw_phase, ext_fw_phase, cli_fw_phase = uid(), uid(), uid()
    app_embed_ext_phase, app_embed_cli_phase = uid(), uid()

    # Container proxies & dependencies
    def dep(target_id: str) -> tuple[str, str, str]:
        proxy_id = uid()
        dep_id = uid()
        proxy_def = f"""\t\t{proxy_id} = {{
\t\t\tisa = PBXContainerItemProxy;
\t\t\tcontainerPortal = {proj_id};
\t\t\tproxyType = 1;
\t\t\tremoteGlobalIDString = {target_id};
\t\t}};"""
        dep_def = f"""\t\t{dep_id} = {{
\t\t\tisa = PBXTargetDependency;
\t\t\ttarget = {target_id};
\t\t\ttargetProxy = {proxy_id};
\t\t}};"""
        return proxy_id, dep_id, proxy_def + "\n" + dep_def

    _, dep_core_for_app, d1 = dep(core_target)
    _, dep_core_for_ext, d2 = dep(core_target)
    _, dep_core_for_cli, d3 = dep(core_target)
    _, dep_ext_for_app, d4 = dep(ext_target)
    _, dep_cli_for_app, d5 = dep(cli_target)

    # Build configurations
    proj_cfg_debug, proj_cfg_list = uid(), uid()
    core_cfg_debug, core_cfg_list = uid(), uid()
    app_cfg_debug, app_cfg_list = uid(), uid()
    ext_cfg_debug, ext_cfg_list = uid(), uid()
    cli_cfg_debug, cli_cfg_list = uid(), uid()

    pbxproj = f"""// !$*UTF8*$!
{{
\tarchiveVersion = 1;
\tclasses = {{
\t}};
\tobjectVersion = 56;
\tobjects = {{

/* Begin PBXBuildFile section */
{chr(10).join(all_build_files)}
/* End PBXBuildFile section */

/* Begin PBXContainerItemProxy section */
{d1}
{d2}
{d3}
{d4}
{d5}
/* End PBXContainerItemProxy section */

/* Begin PBXCopyFilesBuildPhase section */
\t\t{app_embed_ext_phase} /* Embed PlugIns */ = {{
\t\t\tisa = PBXCopyFilesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tdstPath = "";
\t\t\tdstSubfolderSpec = 13;
\t\t\tfiles = (
\t\t\t\t{bf_embed_ext},
\t\t\t);
\t\t\tname = "Embed PlugIns";
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
\t\t{app_embed_cli_phase} /* Embed Helpers */ = {{
\t\t\tisa = PBXCopyFilesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tdstPath = Contents/Helpers;
\t\t\tdstSubfolderSpec = 1;
\t\t\tfiles = (
\t\t\t\t{bf_embed_cli},
\t\t\t);
\t\t\tname = "Embed Helpers";
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
/* End PBXCopyFilesBuildPhase section */

/* Begin PBXFileReference section */
{chr(10).join(file_refs)}
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
\t\t{app_fw_phase} = {{
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = ({bf_core_app}, );
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
\t\t{ext_fw_phase} = {{
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = ({bf_core_ext}, );
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
\t\t{cli_fw_phase} = {{
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = ({bf_core_cli}, );
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
\t\t{root_group} = {{
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\t{sources_group} /* Sources */,
\t\t\t\t{products_group} /* Products */,
\t\t\t);
\t\t\tsourceTree = "<group>";
\t\t}};
\t\t{sources_group} /* Sources */ = {{
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
{chr(10).join(group_children)}
\t\t\t);
\t\t\tname = Sources;
\t\t\tsourceTree = "<group>";
\t\t}};
\t\t{products_group} /* Products */ = {{
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\t{core_prod},
\t\t\t\t{app_prod},
\t\t\t\t{ext_prod},
\t\t\t\t{cli_prod},
\t\t\t);
\t\t\tname = Products;
\t\t\tsourceTree = "<group>";
\t\t}};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
\t\t{core_target} /* SpikeCore */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {core_cfg_list};
\t\t\tbuildPhases = ({core_src_phase}, );
\t\t\tbuildRules = ();
\t\t\tdependencies = ();
\t\t\tname = SpikeCore;
\t\t\tproductName = SpikeCore;
\t\t\tproductReference = {core_prod};
\t\t\tproductType = "com.apple.product-type.library.static";
\t\t}};
\t\t{ext_target} /* OutpostDriveSpikeFileProvider */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {ext_cfg_list};
\t\t\tbuildPhases = ({ext_src_phase}, {ext_fw_phase}, );
\t\t\tbuildRules = ();
\t\t\tdependencies = ({dep_core_for_ext}, );
\t\t\tname = OutpostDriveSpikeFileProvider;
\t\t\tproductName = OutpostDriveSpikeFileProvider;
\t\t\tproductReference = {ext_prod};
\t\t\tproductType = "com.apple.product-type.app-extension";
\t\t}};
\t\t{cli_target} /* OutpostDriveSpikeCLI */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {cli_cfg_list};
\t\t\tbuildPhases = ({cli_src_phase}, {cli_fw_phase}, );
\t\t\tbuildRules = ();
\t\t\tdependencies = ({dep_core_for_cli}, );
\t\t\tname = OutpostDriveSpikeCLI;
\t\t\tproductName = "outpost-drive";
\t\t\tproductReference = {cli_prod};
\t\t\tproductType = "com.apple.product-type.application";
\t\t}};
\t\t{app_target} /* OutpostDriveSpike */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {app_cfg_list};
\t\t\tbuildPhases = ({app_src_phase}, {app_fw_phase}, {app_embed_ext_phase}, {app_embed_cli_phase}, );
\t\t\tbuildRules = ();
\t\t\tdependencies = ({dep_core_for_app}, {dep_ext_for_app}, {dep_cli_for_app}, );
\t\t\tname = OutpostDriveSpike;
\t\t\tproductName = OutpostDriveSpike;
\t\t\tproductReference = {app_prod};
\t\t\tproductType = "com.apple.product-type.application";
\t\t}};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
\t\t{proj_id} = {{
\t\t\tisa = PBXProject;
\t\t\tattributes = {{
\t\t\t\tBuildIndependentTargetsInParallel = 1;
\t\t\t\tLastUpgradeCheck = 2600;
\t\t\t}};
\t\t\tbuildConfigurationList = {proj_cfg_list};
\t\t\tcompatibilityVersion = "Xcode 14.0";
\t\t\tdevelopmentRegion = en;
\t\t\thasScannedForEncodings = 0;
\t\t\tknownRegions = (en, Base, );
\t\t\tmainGroup = {root_group};
\t\t\tproductRefGroup = {products_group};
\t\t\tprojectDirPath = "";
\t\t\tprojectRoot = "";
\t\t\ttargets = ({core_target}, {ext_target}, {cli_target}, {app_target}, );
\t\t}};
/* End PBXProject section */

/* Begin PBXSourcesBuildPhase section */
\t\t{core_src_phase} = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = ({", ".join(bf for bf, _, _ in core_build_files)});
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
\t\t{app_src_phase} = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = ({", ".join(bf for bf, _, _ in app_build_files)});
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
\t\t{ext_src_phase} = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = ({", ".join(bf for bf, _, _ in ext_build_files)});
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
\t\t{cli_src_phase} = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = ({", ".join(bf for bf, _, _ in cli_build_files)});
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
/* End PBXSourcesBuildPhase section */

/* Begin XCBuildConfiguration section */
\t\t{proj_cfg_debug} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tALWAYS_SEARCH_USER_PATHS = NO;
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tDEVELOPMENT_TEAM = {args.team_id};
\t\t\t\tENABLE_HARDENED_RUNTIME = YES;
\t\t\t\tMACOSX_DEPLOYMENT_TARGET = 15.0;
\t\t\t\tSDKROOT = macosx;
\t\t\t\tSWIFT_VERSION = 6.0;
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{core_cfg_debug} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tAPPLICATION_EXTENSION_API_ONLY = YES;
\t\t\t\tPRODUCT_MODULE_NAME = SpikeCore;
\t\t\t\tPRODUCT_NAME = SpikeCore;
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{app_cfg_debug} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tCODE_SIGN_ENTITLEMENTS = "{res_out / 'App.entitlements'}";
\t\t\t\tINFOPLIST_FILE = "{res_out / 'App-Info.plist'}";
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "{args.bundle_id}";
\t\t\t\tPRODUCT_NAME = OutpostDriveSpike;
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{ext_cfg_debug} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tAPPLICATION_EXTENSION_API_ONLY = YES;
\t\t\t\tCODE_SIGN_ENTITLEMENTS = "{res_out / 'Extension.entitlements'}";
\t\t\t\tINFOPLIST_FILE = "{res_out / 'Extension-Info.plist'}";
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "{args.bundle_id}.file-provider";
\t\t\t\tPRODUCT_NAME = OutpostDriveSpikeFileProvider;
\t\t\t\tSKIP_INSTALL = YES;
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{cli_cfg_debug} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tCODE_SIGN_ENTITLEMENTS = "{res_out / 'CLI.entitlements'}";
\t\t\t\tINFOPLIST_FILE = "{res_out / 'CLI-Info.plist'}";
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "{args.bundle_id}.cli";
\t\t\t\tPRODUCT_NAME = "outpost-drive";
\t\t\t\tSKIP_INSTALL = YES;
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
\t\t{proj_cfg_list} = {{ isa = XCConfigurationList; buildConfigurations = ({proj_cfg_debug}, ); defaultConfigurationIsVisible = 0; defaultConfigurationName = Debug; }};
\t\t{core_cfg_list} = {{ isa = XCConfigurationList; buildConfigurations = ({core_cfg_debug}, ); defaultConfigurationIsVisible = 0; defaultConfigurationName = Debug; }};
\t\t{app_cfg_list} = {{ isa = XCConfigurationList; buildConfigurations = ({app_cfg_debug}, ); defaultConfigurationIsVisible = 0; defaultConfigurationName = Debug; }};
\t\t{ext_cfg_list} = {{ isa = XCConfigurationList; buildConfigurations = ({ext_cfg_debug}, ); defaultConfigurationIsVisible = 0; defaultConfigurationName = Debug; }};
\t\t{cli_cfg_list} = {{ isa = XCConfigurationList; buildConfigurations = ({cli_cfg_debug}, ); defaultConfigurationIsVisible = 0; defaultConfigurationName = Debug; }};
/* End XCConfigurationList section */

\t}};
\trootObject = {proj_id};
}}
"""

    (proj_dir / "project.pbxproj").write_text(pbxproj, encoding="utf-8")

    # Write a shared Xcode scheme so `-scheme OutpostDriveSpike -destination platform=macOS`
    # activates automatic provisioning device registration & profile creation.
    scheme_dir = proj_dir / "xcshareddata" / "xcschemes"
    scheme_dir.mkdir(parents=True, exist_ok=True)
    scheme_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<Scheme
   LastUpgradeVersion = "2600"
   version = "1.7">
   <BuildAction
      parallelizeBuildables = "YES"
      buildImplicitDependencies = "YES">
      <BuildActionEntries>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "YES"
            buildForProfiling = "YES"
            buildForArchiving = "YES"
            buildForAnalyzing = "YES">
            <BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "{app_target}"
               BuildableName = "OutpostDriveSpike.app"
               BlueprintName = "OutpostDriveSpike"
               ReferencedContainer = "container:OutpostDriveSpike.xcodeproj">
            </BuildableReference>
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <LaunchAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      launchStyle = "0"
      useCustomWorkingDirectory = "NO"
      ignoresPersistentStateOnLaunch = "NO"
      debugDocumentVersioning = "YES"
      debugServiceExtension = "internal"
      allowLocationSimulation = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
         <BuildableReference
            BuildableIdentifier = "primary"
            BlueprintIdentifier = "{app_target}"
            BuildableName = "OutpostDriveSpike.app"
            BlueprintName = "OutpostDriveSpike"
            ReferencedContainer = "container:OutpostDriveSpike.xcodeproj">
         </BuildableReference>
      </BuildableProductRunnable>
   </LaunchAction>
</Scheme>
"""
    (scheme_dir / "OutpostDriveSpike.xcscheme").write_text(scheme_xml, encoding="utf-8")
    print(f"Generated Xcode project at {proj_dir} (testing_mode={args.testing_mode})")


if __name__ == "__main__":
    main()
