import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { sha256 } from '@forgeax/engine-types';
import { desktopGameAddons, NATIVE_GAME_ENTRY, PLAYER_CONFIG_FILE } from './build/native-layout.js';
import { defaultForgeaxWindowsIcon } from './default-icon.js';
import { DIST_MANIFEST_FILE, type DistManifest, verifyDist, writeDistManifest } from './dist.js';
import { hashFile, isFilesystemPathWithin } from './filesystem-path.js';
import { scanBundleForNodeImports } from './native-host-scaffold.js';
import type { BuildOptions, CommandResult, PackageOptions, ProjectFacts } from './types.js';
import { completeCommand, failCommand, hasForbiddenPackageOption, xmlEscape } from './types.js';

export type WindowsNativeRuntimeTrack = 'node-legacy' | 'v8-host';

export function nativeInstallerSource(options: {
  readonly name: string;
  readonly shortcutName: string;
  readonly publisher: string;
  readonly version: string;
  readonly installKey: string;
  readonly upgradeCode: string;
  readonly productCode: string;
}): string {
  return `<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Package Name="${xmlEscape(options.name)}" Manufacturer="${xmlEscape(options.publisher)}" Version="${options.version}" Scope="perMachine" UpgradeCode="${options.upgradeCode}" ProductCode="${options.productCode}">
    <MajorUpgrade DowngradeErrorMessage="A newer version of this game is already installed." />
    <MediaTemplate EmbedCab="yes" /><Property Id="DISABLEADVTSHORTCUTS" Value="1" />
    <Icon Id="GameIcon.ico" SourceFile="Game.ico" /><Property Id="ARPPRODUCTICON" Value="GameIcon.ico" />
    <StandardDirectory Id="ProgramFiles64Folder"><Directory Id="INSTALLFOLDER" Name="${options.installKey}"><Directory Id="GameFolder" Name="game" /><Directory Id="RuntimeFolder" Name="runtime" /><Component Id="Launcher"><File Id="LauncherExe" Source="payload\\Game.exe" KeyPath="yes"><Shortcut Id="LaunchGame" Name="${xmlEscape(options.shortcutName)}" Icon="GameIcon.ico" Advertise="yes" Directory="ProgramMenuFolder" WorkingDirectory="INSTALLFOLDER" /></File></Component></Directory></StandardDirectory>
    <StandardDirectory Id="ProgramMenuFolder" />
    <Feature Id="Game" Title="${xmlEscape(options.name)}" Level="1"><ComponentRef Id="Launcher" /><ComponentGroupRef Id="GameFiles" /><ComponentGroupRef Id="RuntimeFiles" /></Feature>
  </Package>
  <Fragment><ComponentGroup Id="GameFiles" Directory="GameFolder"><Files Include="payload\\game\\**" /></ComponentGroup><ComponentGroup Id="RuntimeFiles" Directory="RuntimeFolder"><Files Include="payload\\runtime\\**" /></ComponentGroup></Fragment>
</Wix>
`;
}

function csharpStringEscape(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r', '')
    .replaceAll('\n', ' ');
}

export function nativeLauncherSource(
  installKey: string,
  title = 'ForgeaX game',
  runtimeTrack: WindowsNativeRuntimeTrack = 'node-legacy',
): string {
  const escapedTitle = csharpStringEscape(title);
  const runtimeExe = runtimeTrack === 'v8-host' ? 'forgeax-v8-host.exe' : 'node.exe';
  const argInit =
    runtimeTrack === 'v8-host'
      ? `string dataRoot = Path.Combine(local, "ForgeaX", "${installKey}", "data");
            string cacheDir = Path.Combine(local, "ForgeaX", "${installKey}", "pso-cache");
            Directory.CreateDirectory(dataRoot);
            Directory.CreateDirectory(cacheDir);
            string gameDir = Path.Combine(root, "game");
            var argList = new StringBuilder();
            argList.Append(QuoteArg(Path.Combine(gameDir, "${NATIVE_GAME_ENTRY}")));
            argList.Append(" --asset-root "); argList.Append(QuoteArg(gameDir));
            argList.Append(" --data-root "); argList.Append(QuoteArg(dataRoot));
            argList.Append(" --pipeline-cache-dir "); argList.Append(QuoteArg(cacheDir));
            if (args != null && args.Length > 0) { argList.Append(" --"); foreach (string a in args) { argList.Append(' '); argList.Append(QuoteArg(a)); } }`
      : `var argList = new StringBuilder("${NATIVE_GAME_ENTRY}");
            if (args != null) { foreach (string a in args) { argList.Append(' '); argList.Append(QuoteArg(a)); } }`;
  return String.raw`using System; using System.Diagnostics; using System.Globalization; using System.IO; using System.Text; using System.Windows.Forms;
internal static class ForgeaXLauncher {
    private static string QuoteArg(string arg) {
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
        var sb = new StringBuilder(); sb.Append('"'); int backslashes = 0;
        foreach (char c in arg) {
            if (c == '\\') { backslashes++; }
            else if (c == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); backslashes = 0; }
            else { if (backslashes > 0) { sb.Append('\\', backslashes); backslashes = 0; } sb.Append(c); }
        }
        if (backslashes > 0) sb.Append('\\', backslashes * 2);
        sb.Append('"'); return sb.ToString();
    }
    [STAThread]
    private static int Main(string[] args) {
        string logPath = null;
        try {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (String.IsNullOrWhiteSpace(local)) local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string logs = Path.Combine(local, "ForgeaX", "${installKey}", "logs");
            Directory.CreateDirectory(logs);
            logPath = Path.Combine(logs, DateTime.UtcNow.ToString("yyyyMMddTHHmmssfff", CultureInfo.InvariantCulture) + "-" + Process.GetCurrentProcess().Id + ".log");
            ${argInit}
            var game = new ProcessStartInfo { FileName = Path.Combine(Path.Combine(root, "runtime"), "${runtimeExe}"), WorkingDirectory = Path.Combine(root, "game"), Arguments = argList.ToString(), UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            using (var writer = new StreamWriter(new FileStream(logPath, FileMode.CreateNew, FileAccess.Write, FileShare.ReadWrite)))
            using (var process = new Process { StartInfo = game }) {
                writer.AutoFlush = true; var writeLock = new object();
                process.OutputDataReceived += (s, e) => { if (e.Data != null) lock (writeLock) writer.WriteLine(e.Data); };
                process.ErrorDataReceived += (s, e) => { if (e.Data != null) lock (writeLock) writer.WriteLine("[stderr] " + e.Data); };
                process.Start(); writer.WriteLine("GAME_PID=" + process.Id);
                process.BeginOutputReadLine(); process.BeginErrorReadLine(); process.WaitForExit();
                writer.WriteLine("GAME_EXIT=" + process.ExitCode);
                if (process.ExitCode == 0) return 0;
            }
            MessageBox.Show("The game stopped with an error. Log: " + logPath, "${escapedTitle}", MessageBoxButtons.OK, MessageBoxIcon.Error);
        } catch (Exception error) {
            MessageBox.Show(error.Message + (logPath == null ? "" : "\nLog: " + logPath), "${escapedTitle}", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        return 1;
    }
}
`;
}

const run = promisify(execFile);

export { run as runNativePackageTool };

export const windowsNativeTarget = {
  platform: 'windows',
  arch: 'x64',
  addons: desktopGameAddons('win32', 'x64'),
} as const;

const vcLibraries = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'] as const;

function nativeToolOutput(cause: unknown): string | undefined {
  if (cause === null || typeof cause !== 'object') return undefined;
  const failure = cause as { stdout?: unknown; stderr?: unknown };
  const text = [failure.stdout, failure.stderr]
    .filter((output): output is string => typeof output === 'string')
    .map((output) => output.trim())
    .filter(Boolean)
    .join('\n');
  return text.length === 0 ? undefined : text.slice(-4096);
}

function installerGuid(parts: readonly string[]): string {
  const bytes = createHash('sha256')
    .update('forgeax:msi:v1:')
    .update(JSON.stringify(parts))
    .digest();
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x80, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString('hex', 0, 16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

function timestampEndpoint(input: string): URL | undefined {
  try {
    const url = new URL(input);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

interface InstallerSignature {
  readonly thumbprint: string;
  readonly timestamp: string;
  readonly machine: boolean;
}

function planNativePackageSignature(
  options: PackageOptions,
): CommandResult<InstallerSignature | undefined> {
  const thumbprint = options.signThumbprint?.replaceAll(' ', '').toUpperCase();
  const timestamp =
    options.timestampUrl === undefined ? undefined : timestampEndpoint(options.timestampUrl);
  if (
    (options.signStore !== undefined && !['user', 'machine'].includes(options.signStore)) ||
    (thumbprint === undefined &&
      (options.timestampUrl !== undefined || options.signStore !== undefined)) ||
    (thumbprint !== undefined && (!/^[0-9A-F]{40}$/.test(thumbprint) || timestamp === undefined))
  )
    return failCommand(
      'native-package-signing-invalid',
      'a signing certificate thumbprint and RFC 3161 timestamp URL',
      'Use --sign-thumbprint and --timestamp-url together. The certificate store defaults to CurrentUser\\My.',
    );
  return completeCommand(
    thumbprint && timestamp
      ? { thumbprint, timestamp: timestamp.href, machine: options.signStore === 'machine' }
      : undefined,
  );
}

function isMsiVersion(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,4})$/.test(value) &&
    value.split('.').every((part, index) => Number(part) <= (index === 2 ? 65535 : 255))
  );
}

function validateNativePackageTarget(options: PackageOptions, portable: boolean) {
  const wrongPlatform = options.platform !== undefined && options.platform !== 'windows';
  const wrongArch = options.arch !== undefined && options.arch !== 'x64';
  if (wrongPlatform || wrongArch || hasForbiddenPackageOption('native-windows', options)) {
    return failCommand(
      'native-package-target-invalid',
      portable
        ? 'a Windows x64 portable native bundle destination'
        : 'a Windows x64 native MSI destination',
      'Use --platform windows --arch x64. Compression options belong to web-zip.',
    );
  }
  return undefined;
}

function validateNativePackageIcon(icon: string | undefined) {
  if (icon === undefined) return undefined;
  const trimmed = icon.trim();
  if (!trimmed || trimmed.includes('\0') || !trimmed.toLowerCase().endsWith('.ico')) {
    return failCommand(
      'native-package-icon-invalid',
      'a Windows .ico file path',
      'Pass --icon path/to/game.ico or omit it to embed the default ForgeAX Engine icon.',
    );
  }
  return undefined;
}

function validateNativePackageIdentity(
  version: unknown,
  publisher: string | undefined,
  channel: string,
  options: PackageOptions,
  portable: boolean,
  runtimeTrack: WindowsNativeRuntimeTrack,
) {
  if (!isMsiVersion(version) || !publisher || !/^[a-z][a-z0-9-]{0,30}$/.test(channel))
    return failCommand(
      'native-package-identity-invalid',
      'a publisher, an MSI version and a release channel',
      'Pass --publisher and use a major.minor.build version such as --version 1.0.0. Channel defaults to stable.',
    );
  if (!portable && runtimeTrack === 'node-legacy' && (!options.nodeDist || !options.vcRuntime))
    return failCommand(
      'native-package-runtime-missing',
      'explicit Node and Visual C++ redistribute directories (or --v8-host-binary)',
      'Pass --v8-host-binary <path/to/forgeax-v8-host.exe> for zero-Node V8 Host, or --node-dist with --vc-runtime.',
    );
  if (!portable && runtimeTrack === 'v8-host' && !options.vcRuntime)
    return failCommand(
      'native-package-runtime-missing',
      'a Visual C++ redistribute directory for the V8 Host MSI',
      'Pass --vc-runtime for the x64 Microsoft.VC143.CRT directory alongside --v8-host-binary.',
    );
  return undefined;
}

function resolveNativePackagePaths(
  root: string,
  options: PackageOptions,
  v8HostBinary: string | undefined,
  iconTrimmed: string | undefined,
) {
  return {
    nodeDist: options.nodeDist ? resolve(root, options.nodeDist) : undefined,
    v8HostBinary: v8HostBinary ? resolve(root, v8HostBinary) : undefined,
    vcRuntime: options.vcRuntime ? resolve(root, options.vcRuntime) : undefined,
    icon: iconTrimmed === undefined ? undefined : resolve(root, iconTrimmed),
  };
}

/** Validate public inputs before invoking a builder or signer. */
export function planNativePackage(
  facts: Pick<ProjectFacts, 'root' | 'id' | 'name' | 'packageJson'>,
  options: PackageOptions,
) {
  const portable = options.portable === true;
  const v8HostBinary = options.v8HostBinary?.trim();
  const runtimeTrack: WindowsNativeRuntimeTrack = v8HostBinary ? 'v8-host' : 'node-legacy';
  const version = options.version ?? facts.packageJson.version;
  const publisher = options.publisher?.trim() || (portable ? 'ForgeaX' : undefined);
  const channel = options.channel ?? 'stable';
  const targetError = validateNativePackageTarget(options, portable);
  if (targetError !== undefined) return targetError;
  const identityError = validateNativePackageIdentity(
    version,
    publisher,
    channel,
    options,
    portable,
    runtimeTrack,
  );
  if (identityError !== undefined) return identityError;
  const iconError = validateNativePackageIcon(options.icon);
  if (iconError !== undefined) return iconError;
  const iconTrimmed = options.icon?.trim();
  const resolvedVersion = version as string;
  const resolvedPublisher = publisher as string;
  const signature = planNativePackageSignature(options);
  if (!signature.ok) return signature;
  const upgradeCode = installerGuid([resolvedPublisher, facts.id, channel]);
  const slug = facts.id
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 32);
  const installKey = `ForgeaX-${slug}-${upgradeCode.slice(0, 8)}`;
  const fallbackName = installKey;
  const name = channel === 'stable' ? facts.name : `${facts.name} (${channel})`;
  const safeBaseName = name.replace(/[<>:"/\\|?*]/g, '-').replace(/[. ]+$/, '') || fallbackName;
  const shortcutName = `${safeBaseName} [${upgradeCode.slice(0, 8)}]`;
  const executableName = portable ? `${safeBaseName}.exe` : 'Game.exe';
  const output = portable
    ? planNativePortableOutput(
        facts.root,
        options.output ?? `release/${installKey}-${resolvedVersion}-windows-x64`,
      )
    : planNativeInstallerOutput(
        facts.root,
        options.output ?? `release/${installKey}-${resolvedVersion}-windows-x64.msi`,
        'msi',
      );
  if (!output.ok) return output;
  return {
    ok: true as const,
    value: {
      portable,
      runtimeTrack,
      name,
      executableName,
      shortcutName,
      publisher: resolvedPublisher,
      version: resolvedVersion,
      channel,
      upgradeCode,
      productCode: installerGuid([upgradeCode, resolvedVersion]),
      installKey,
      output: output.value,
      ...resolveNativePackagePaths(facts.root, options, v8HostBinary, iconTrimmed),
      signature: signature.value,
    },
  };
}

async function sign(path: string, options: InstallerSignature, cwd: string) {
  await run(
    'signtool.exe',
    [
      'sign',
      '/s',
      'My',
      ...(options.machine ? ['/sm'] : []),
      '/sha1',
      options.thumbprint,
      '/fd',
      'SHA256',
      '/tr',
      options.timestamp,
      '/td',
      'SHA256',
      path,
    ],
    { cwd, timeout: 120_000, windowsHide: true },
  );
  await run('signtool.exe', ['verify', '/pa', '/tw', path], {
    cwd,
    timeout: 120_000,
    windowsHide: true,
  });
}

export async function verifyPackagedNode(
  executable: string,
  target: 'win32' | 'darwin',
): Promise<CommandResult<string>> {
  const probe = await run(
    executable,
    [
      '-p',
      'JSON.stringify([process.release.name, process.platform, process.arch, process.versions.node])',
    ],
    {
      cwd: dirname(executable),
      timeout: 10_000,
      windowsHide: true,
      ...(target === 'darwin' ? { env: nativeNodeEnvironment() } : {}),
    },
  );
  const [runtime, platform, arch, nodeVersion] = JSON.parse(probe.stdout) as [
    string,
    string,
    string,
    string,
  ];
  const [major = Number.NaN, minor = Number.NaN] = nodeVersion.split('.').map(Number);
  if (
    runtime !== 'node' ||
    platform !== target ||
    arch !== (target === 'win32' ? 'x64' : 'arm64') ||
    !Number.isInteger(major) ||
    !Number.isInteger(minor) ||
    major < 22 ||
    (major === 22 && minor < 13)
  )
    return failCommand(
      'native-package-runtime-incompatible',
      target === 'win32' ? 'Windows x64 Node.js >=22.13.0' : 'macOS arm64 Node.js >=22.13.0',
      'Use the corresponding extracted official Node distribution for --node-dist.',
      { runtime, platform, arch, nodeVersion },
    );
  return { ok: true, value: nodeVersion };
}

type InstallerKind = 'dmg' | 'msi' | 'portable';

export function planNativePortableOutput(root: string, destination: string) {
  const trimmed = destination.trim();
  if (!trimmed || trimmed.includes('\0'))
    return failCommand(
      'native-package-output-invalid',
      'a portable output directory outside the project dist directory',
      'Choose --output release/game-windows-x64.',
      { output: destination },
    );
  const output = resolve(root, trimmed);
  const lower = output.toLowerCase();
  if (
    lower.endsWith('.msi') ||
    lower.endsWith('.dmg') ||
    isFilesystemPathWithin(resolve(root, 'dist'), output)
  )
    return failCommand(
      'native-package-output-invalid',
      'a portable output directory outside the project dist directory',
      'Choose a directory path such as --output release/game-windows-x64.',
      { output },
    );
  return completeCommand(output);
}

export function planNativeInstallerOutput(root: string, destination: string, kind: 'dmg' | 'msi') {
  const output = resolve(root, destination);
  if (
    !output.toLowerCase().endsWith(`.${kind}`) ||
    isFilesystemPathWithin(resolve(root, 'dist'), output)
  )
    return failCommand(
      'native-package-output-invalid',
      `a${kind === 'msi' ? 'n' : ''} .${kind} output outside the project dist directory`,
      `Choose --output release/game.${kind}.`,
      { output },
    );
  return completeCommand(output);
}

/** Keep destination admission, staging and retirement in the installer transaction. */
export async function buildNativeInstaller(
  output: string,
  kind: InstallerKind,
  build: (stage: string, progress: { phase: string }) => Promise<CommandResult<unknown>>,
  preflight?: () => Promise<unknown>,
): Promise<CommandResult<unknown>> {
  const windows = kind === 'msi' || kind === 'portable';
  const label = kind === 'portable' ? 'portable directory' : kind.toUpperCase();
  const progress = { phase: windows ? 'preflight' : 'staging' };
  let stage: string | undefined;
  try {
    const existing = await lstat(output).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ENOENT') return undefined;
      if (!windows) throw cause;
      return null;
    });
    if (existing === null)
      return failCommand(
        'native-package-output-unavailable',
        `an accessible ${label} output path`,
        'Check the output directory permissions.',
        { output },
      );
    if (existing !== undefined)
      return failCommand(
        'native-package-output-exists',
        `an unused ${label} output path`,
        'Choose a new --output path.',
        { output },
      );
    if (preflight !== undefined) await preflight();
    progress.phase = 'staging';
    const parent = dirname(output);
    await mkdir(parent, { recursive: true });
    stage = await mkdtemp(join(parent, `.forgeax-${kind}-`));
    return await build(stage, progress);
  } catch (cause) {
    const toolOutput = nativeToolOutput(cause);
    return failCommand(
      'native-package-failed',
      kind === 'portable'
        ? 'a verified Windows portable native bundle'
        : windows
          ? 'a verified Windows installer'
          : 'a verified macOS disk image',
      windows
        ? 'Inspect the named phase and provide the matching Windows build or signing input.'
        : 'Inspect the failing phase and provide the matching macOS runtime or signing input.',
      {
        phase: progress.phase,
        reason: cause instanceof Error ? cause.message : String(cause),
        ...(toolOutput === undefined ? {} : { toolOutput }),
      },
    );
  } finally {
    if (stage !== undefined)
      await rm(stage, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  }
}

function resolvePortableVcRuntime(explicitDir: string | undefined): string {
  if (explicitDir !== undefined) return explicitDir;
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const candidates = [join(systemRoot, 'System32')];
  for (const dir of candidates) {
    if (vcLibraries.every((name) => existsSync(join(dir, name)))) return dir;
  }
  throw new Error(
    `Missing Visual C++ runtime libraries (${vcLibraries.join(', ')}). Pass --vc-runtime pointing to x64 Microsoft.VC143.CRT.`,
  );
}

/** Write the validated custom .ico or the default official ForgeAX Engine icon into the staging directory. */
export async function stageWindowsPackageIcon(
  stage: string,
  customIconPath: string | undefined,
): Promise<{ readonly path: string; readonly source: 'custom' | 'engine-default' }> {
  const destination = join(stage, 'Game.ico');
  const bytes =
    customIconPath === undefined ? defaultForgeaxWindowsIcon() : await readFile(customIconPath);
  if (
    bytes.length < 22 ||
    bytes.readUInt16LE(0) !== 0 ||
    bytes.readUInt16LE(2) !== 1 ||
    bytes.readUInt16LE(4) === 0
  )
    throw new Error(`Invalid Windows .ico icon file: ${customIconPath ?? 'default ForgeAX icon'}`);
  await writeFile(destination, bytes);
  return { path: destination, source: customIconPath === undefined ? 'engine-default' : 'custom' };
}

export async function publishNativeInstaller(installer: string, output: string) {
  const receipt = await hashFile(installer);
  await link(installer, output);
  return receipt;
}

export function nativeNodeEnvironment(): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: _options, NODE_PATH: _path, ...environment } = process.env;
  return environment;
}

export async function sealNativePackageGame(
  facts: ProjectFacts,
  game: string,
  version: string,
  distribution: Pick<DistManifest, 'base' | 'materialProfile'>,
) {
  // Even identical gameplay bytes belong to distinguishable installed releases.
  await writeFile(join(game, 'forgeax-native-release.json'), `${JSON.stringify({ version })}\n`);
  await writeDistManifest(facts, distribution.base, game, 'native', distribution.materialProfile);
  const verified = await verifyDist(game);
  if (!verified.ok) throw new Error(`${verified.error.code}: ${verified.error.expected}`);
  return sha256(await readFile(join(game, DIST_MANIFEST_FILE)));
}

/** The Node route needs its addons for one OS; a Player game directory serves every OS. */
export type NativePackageGameTarget =
  | { platform: 'windows' | 'macos'; arch: 'x64' | 'arm64'; addons: readonly string[] }
  | { readonly player: true };

/** The build a packager runs and the files that build must have sealed. */
export function nativePackageGameRequest(
  facts: ProjectFacts,
  game: string,
  target: NativePackageGameTarget,
  json: PackageOptions['json'],
): { readonly build: BuildOptions; readonly required: readonly string[] } {
  const player = 'player' in target;
  return {
    build: {
      root: facts.root,
      target: 'native',
      ...(player ? { player: true } : { platform: target.platform, arch: target.arch }),
      outDir: game,
      base: './',
      ...(json === undefined ? {} : { json }),
    },
    required: [NATIVE_GAME_ENTRY, ...(player ? [PLAYER_CONFIG_FILE] : target.addons)],
  };
}

export async function buildNativePackageGame(
  facts: ProjectFacts,
  game: string,
  target: NativePackageGameTarget,
  json: PackageOptions['json'],
) {
  const { buildProject } = await import('./host.js');
  const request = nativePackageGameRequest(facts, game, target, json);
  const built = await buildProject(request.build);
  if (!built.ok) return built;
  const verified = await verifyDist(game);
  if (!verified.ok) return verified;
  const files = new Set(verified.value.artifacts.map((artifact) => artifact.path));
  if (
    verified.value.target !== 'native' ||
    verified.value.project.id !== facts.id ||
    !request.required.every((relative) => files.has(relative))
  )
    return failCommand(
      'native-package-game-invalid',
      'player' in target
        ? 'a sealed Player game directory'
        : `a sealed ${target.platform} ${target.arch} game distribution`,
      'player' in target
        ? 'Rebuild the project with --target native --player.'
        : 'Rebuild the project with the matching native addon.',
    );
  return verified;
}

async function stageWindowsRuntimeAndBuildGame(
  facts: ProjectFacts,
  job: {
    readonly portable: boolean;
    readonly runtimeTrack: WindowsNativeRuntimeTrack;
    readonly nodeDist?: string | undefined;
    readonly v8HostBinary?: string | undefined;
    readonly vcRuntime?: string | undefined;
  },
  bundledRuntime: string,
  game: string,
  options: PackageOptions,
  progress: { phase: string },
): Promise<
  CommandResult<{
    readonly verified: DistManifest;
    readonly nodeVersion?: string | undefined;
  }>
> {
  const vcRuntime = resolvePortableVcRuntime(job.vcRuntime);
  await mkdir(bundledRuntime, { recursive: true });
  progress.phase = 'runtime';
  if (job.runtimeTrack === 'v8-host') {
    if (!job.v8HostBinary || !existsSync(job.v8HostBinary)) {
      return failCommand(
        'native-package-runtime-missing',
        'a valid forgeax-v8-host.exe Windows x64 binary',
        'Pass --v8-host-binary <path/to/forgeax-v8-host.exe>.',
      );
    }
    await copyFile(job.v8HostBinary, join(bundledRuntime, 'forgeax-v8-host.exe'));
    const hostDir = dirname(job.v8HostBinary);
    for (const dll of ['dxcompiler.dll', 'dxil.dll']) {
      const src = join(hostDir, dll);
      if (existsSync(src)) await copyFile(src, join(bundledRuntime, dll));
    }
    await Promise.all(
      vcLibraries.map((name) => copyFile(join(vcRuntime, name), join(bundledRuntime, name))),
    );
    progress.phase = 'game-build';
    const verified = await buildNativePackageGame(facts, game, { player: true }, options.json);
    if (!verified.ok) return verified;
    const scan = await scanBundleForNodeImports(game);
    if (!scan.ok) return scan;
    return completeCommand({ verified: verified.value });
  }
  const nodeDist = job.nodeDist ?? dirname(process.execPath);
  await copyFile(join(nodeDist, 'node.exe'), join(bundledRuntime, 'node.exe'));
  const nodeLicense = join(nodeDist, 'LICENSE');
  if (!job.portable || existsSync(nodeLicense))
    await copyFile(nodeLicense, join(bundledRuntime, 'LICENSE'));
  const runtime = await verifyPackagedNode(join(bundledRuntime, 'node.exe'), 'win32');
  if (!runtime.ok) return runtime;
  progress.phase = 'game-build';
  const verified = await buildNativePackageGame(facts, game, windowsNativeTarget, options.json);
  if (!verified.ok) return verified;
  progress.phase = 'native-runtime';
  // Node loads the addon with altered-search-path semantics. Its dependent
  // VC libraries belong beside the addon so Windows searches them first.
  await Promise.all([
    ...vcLibraries.map((name) => copyFile(join(vcRuntime, name), join(game, 'native', name))),
    copyFile(join(vcRuntime, 'vcruntime140.dll'), join(game, 'audio', 'vcruntime140.dll')),
  ]);
  return completeCommand({ verified: verified.value, nodeVersion: runtime.value });
}

export async function packageNativeProject(
  facts: ProjectFacts,
  options: PackageOptions,
): Promise<CommandResult<unknown>> {
  if (options.platform === 'macos') {
    const { packageMacosNativeProject } = await import('./native-package-macos.js');
    return packageMacosNativeProject(facts, options);
  }
  if (options.platform === 'android' || options.platform === 'ios') {
    const { packageMobileNativeProject } = await import('./native-package-mobile.js');
    return packageMobileNativeProject(facts, options);
  }
  const plan = planNativePackage(facts, options);
  if (!plan.ok) return plan;
  const job = plan.value;
  if (process.platform !== 'win32' || process.arch !== 'x64')
    return failCommand(
      'native-package-host-unsupported',
      'an x64 Windows package producer',
      job.portable
        ? 'Run the portable package command on Windows x64 with .NET Framework and optional SignTool.'
        : 'Run the installer command on Windows x64 with WiX, .NET Framework and optional SignTool.',
    );
  return buildNativeInstaller(
    job.output,
    job.portable ? 'portable' : 'msi',
    async (stage, progress) => {
      const payload = join(stage, 'payload');
      const game = join(payload, 'game');
      const bundledRuntime = join(payload, 'runtime');
      const staged = await stageWindowsRuntimeAndBuildGame(
        facts,
        job,
        bundledRuntime,
        game,
        options,
        progress,
      );
      if (!staged.ok) return staged;
      const { verified, nodeVersion } = staged.value;
      const gameManifestSha256 = await sealNativePackageGame(facts, game, job.version, verified);
      progress.phase = 'launcher';
      const icon = await stageWindowsPackageIcon(stage, job.icon);
      await writeFile(
        join(stage, 'Game.cs'),
        nativeLauncherSource(job.installKey, job.name, job.runtimeTrack),
        'utf8',
      );
      const csc = join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'Microsoft.NET',
        'Framework64',
        'v4.0.30319',
        'csc.exe',
      );
      const launcherRelative = `payload\\${job.executableName}`;
      await run(
        csc,
        [
          '/nologo',
          '/target:winexe',
          '/platform:x64',
          '/optimize+',
          '/win32icon:Game.ico',
          '/reference:System.Windows.Forms.dll',
          `/out:${launcherRelative}`,
          'Game.cs',
        ],
        { cwd: stage, timeout: 30_000, windowsHide: true },
      );
      const stagedLauncher = join(payload, job.executableName);
      if (job.signature) {
        progress.phase = 'launcher-signing';
        await sign(stagedLauncher, job.signature, stage);
      }
      if (job.portable) {
        progress.phase = 'publish';
        const launcher = await hashFile(stagedLauncher);
        await rename(payload, job.output);
        return completeCommand({
          format: 'native',
          mode: 'portable',
          platform: 'windows',
          arch: 'x64',
          runtimeTrack: job.runtimeTrack,
          output: job.output,
          executable: join(job.output, job.executableName),
          project: verified.project,
          version: job.version,
          publisher: job.publisher,
          channel: job.channel,
          installDirectory: job.installKey,
          iconSource: icon.source,
          ...(nodeVersion === undefined ? {} : { nodeVersion }),
          gameManifestSha256,
          signed: job.signature !== undefined,
          ...(job.signature
            ? { signerThumbprint: job.signature.thumbprint, timestampUrl: job.signature.timestamp }
            : {}),
          ...launcher,
        });
      }
      progress.phase = 'installer';
      const installer = join(stage, 'game.msi');
      await writeFile(join(stage, 'Game.wxs'), nativeInstallerSource(job), 'utf8');
      await run('wix.exe', ['build', '-arch', 'x64', '-o', installer, 'Game.wxs'], {
        cwd: stage,
        timeout: 300_000,
        windowsHide: true,
      });
      await run('wix.exe', ['msi', 'validate', installer], {
        cwd: stage,
        timeout: 120_000,
        windowsHide: true,
      });
      if (job.signature) {
        progress.phase = 'installer-signing';
        await sign(installer, job.signature, stage);
      }
      progress.phase = 'publish';
      const published = await publishNativeInstaller(installer, job.output);
      return completeCommand({
        format: 'native',
        mode: 'msi',
        platform: 'windows',
        arch: 'x64',
        runtimeTrack: job.runtimeTrack,
        output: job.output,
        project: verified.project,
        version: job.version,
        publisher: job.publisher,
        channel: job.channel,
        upgradeCode: job.upgradeCode,
        productCode: job.productCode,
        installDirectory: job.installKey,
        shortcutName: job.shortcutName,
        iconSource: icon.source,
        ...(nodeVersion === undefined ? {} : { nodeVersion }),
        gameManifestSha256,
        signed: job.signature !== undefined,
        ...(job.signature
          ? { signerThumbprint: job.signature.thumbprint, timestampUrl: job.signature.timestamp }
          : {}),
        ...published,
      });
    },
    job.portable
      ? undefined
      : () => run('wix.exe', ['--version'], { timeout: 15_000, windowsHide: true }),
  );
}
